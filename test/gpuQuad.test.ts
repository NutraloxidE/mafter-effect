import { describe, expect, it } from "vitest";
import { GPU_QUAD_UNIFORM_FLOATS, isRetainableImageSrc, quadUniforms, solidQuad } from "../src/runtime/compositor/gpuQuad";
import type { Mat4 } from "../src/runtime/mat4";

const affine = (a: number, b: number, c: number, d: number, e: number, f: number): Mat4 =>
  [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, e, f, 0, 1];
const full = { x: 0, y: 0, w: 100, h: 50 };
const white = [1, 1, 1, 1] as const;
const quad = (m: Mat4, isImage: boolean) => quadUniforms(m, full, full, white, 640, 360, isImage);
const local = (u: Float32Array, x: number, y: number) =>
  [u[0]! * x + u[1]! * y + u[4]!, u[2]! * x + u[3]! * y + u[5]!];

describe("quadUniforms", () => {
  it("画面 px から四角形内の座標へ戻せる（回転・拡大・反転）", () => {
    const m = affine(-1.2, 0.5, -0.4, 0.9, 200, 80);
    const u = quad(m, false)!;
    expect(u.length).toBe(GPU_QUAD_UNIFORM_FLOATS);
    for (const [px, py] of [[0, 0], [100, 0], [30, 45]] as const) {
      const [lu, lv] = local(u, m[0] * px + m[4] * py + m[12], m[1] * px + m[5] * py + m[13]);
      expect(lu).toBeCloseTo(px / 100, 4);
      expect(lv).toBeCloseTo(py / 50, 4);
    }
  });

  it("回転していない画像は整数 px に丸めて縁を硬くし、単色は滑らかなまま", () => {
    const m = affine(1, 0, 0, 1, 10.3, 20.7);
    expect([...quad(m, true)!.slice(6, 10)]).toEqual([10, 21, 110, 71]);
    expect(quad(m, true)![20]).toBe(0);
    expect([...quad(m, false)!.slice(6, 10)]).toEqual([10, 20, 111, 71]);
    expect(quad(m, false)![20]).toBe(1);
  });

  it("縦横とも半分以下に縮む画像と、縮退した変形は対象外", () => {
    expect(quad(affine(0.5, 0, 0, 0.5, 0, 0), true)).toBeNull();
    expect(quad(affine(0.5, 0, 0, 0.6, 0, 0), true)).not.toBeNull();
    expect(quad(affine(0.5, 0, 0, 0.5, 0, 0), false)).not.toBeNull();
    expect(quad(affine(0, 0, 0, 1, 0, 0), false)).toBeNull();
  });

  it("\"unrotated\" では回転した変形だけ対象から外す", () => {
    const g = globalThis as { __mafterGpuQuads?: unknown };
    g.__mafterGpuQuads = "unrotated";
    try {
      expect(quad(affine(0.8, 0.6, -0.6, 0.8, 0, 0), false)).toBeNull();
      expect(quad(affine(0, 1, -1, 0, 60, 0), false)).not.toBeNull();
      expect(quad(affine(1, 0, 0, 1, 0, 0), true)).not.toBeNull();
    } finally { delete g.__mafterGpuQuads; }
  });

  it("画面外の外接矩形は画面内に収める", () => {
    expect([...quad(affine(1, 0, 0, 1, -50, 340), false)!.slice(6, 10)]).toEqual([0, 340, 50, 360]);
  });
});

it("solidQuad は 8bit に丸めた色へ不透明度を掛けた premultiplied を渡す", () => {
  const q = solidQuad({
    worldTransform: affine(1, 0, 0, 1, 0, 0), opacity: 0.5,
    color: { r: 1, g: 0.5, b: 0, a: 0.8 }, size: { x: 10, y: 10, z: 0 },
  }, 640, 360)!;
  const tint = [...q.uniforms.slice(16, 20)];
  [0.4, 0.4 * 128 / 255, 0, 0.4].forEach((v, i) => expect(tint[i]).toBeCloseTo(v, 5));
});

it("描き直しが要る SVG とフレームを持ちうる GIF は保持しない", () => {
  expect(["png", "jpeg", "webp", "bmp"].every((t) => isRetainableImageSrc(`data:image/${t};base64,AA`))).toBe(true);
  expect(["data:image/svg+xml;base64,AA", "data:image/gif;base64,AA", "blob:x", "/a.png"].some(isRetainableImageSrc)).toBe(false);
});
