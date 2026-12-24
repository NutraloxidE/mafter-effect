import { describe, expect, it } from "vitest";
import { perspectivePixelMvp } from "../../src/runtime/geom3d/geom3dDomApply";
import { lookAt, multiply, translation, type Mat4 } from "../../src/runtime/mat4";

const W = 1280;
const H = 720;
const P = H / 2 / Math.tan((25 * Math.PI) / 180);

function mul4(m: Mat4, x: number, y: number, z: number): [number, number, number, number] {
  const row = (i: number) => m[i]! * x + m[i + 4]! * y + m[i + 8]! * z + m[i + 12]!;
  return [row(0), row(1), row(2), row(3)];
}

/** DomRenderer.setupCameraRig と同じ cameraPre。 */
function cameraPre(eye: { x: number; y: number; z: number }, poi = { x: W / 2, y: H / 2, z: 0 }): Mat4 {
  return multiply(translation(W / 2, H / 2, P), lookAt(eye, poi, { x: 0, y: 1, z: 0 }));
}

function glScreen(pre: Mat4, p: [number, number, number]) {
  const [x, y, z, w] = mul4(multiply(perspectivePixelMvp(W, H, P), pre), ...p);
  return { x: ((x / w + 1) / 2) * W, y: ((1 - y / w) / 2) * H, depth: z / w };
}

/** CSS `perspective: P` + `perspective-origin: 50% 50%`。 */
function cssScreen(pre: Mat4, p: [number, number, number]) {
  const [x, y, z] = mul4(pre, ...p);
  const s = P / (P - z);
  return { x: W / 2 + (x - W / 2) * s, y: H / 2 + (y - H / 2) * s };
}

const points: [number, number, number][] = [[0, 0, 0], [W, H, 0], [200, 250, 0], [900, 100, -120], [640, 360, 200]];

describe("§5.5f 3D 押し出しの透視投影", () => {
  it("既定カメラでは z=0 の面が等倍で同じ位置に写る", () => {
    const pre = cameraPre({ x: W / 2, y: H / 2, z: P });
    for (const [x, y] of [[0, 0], [W, H], [200, 250]] as const) {
      const s = glScreen(pre, [x, y, 0]);
      expect(s.x).toBeCloseTo(x, 4);
      expect(s.y).toBeCloseTo(y, 4);
    }
  });

  it.each([
    ["既定", { x: W / 2, y: H / 2, z: P }],
    ["寄り", { x: W / 2, y: H / 2, z: P / 2 }],
    ["引き", { x: W / 2, y: H / 2, z: P * 3 }],
    ["斜め", { x: 200, y: 100, z: P }],
  ])("CSS の 3D 層と同じ画面位置になる: %s", (_name, eye) => {
    const pre = cameraPre(eye);
    for (const p of points) {
      const gl = glScreen(pre, p);
      const css = cssScreen(pre, p);
      expect(gl.x).toBeCloseTo(css.x, 3);
      expect(gl.y).toBeCloseTo(css.y, 3);
    }
  });

  it("手前ほど深度が小さく、遠くてもクリップされない", () => {
    const pre = cameraPre({ x: W / 2, y: H / 2, z: P });
    const depths = [P * 0.9, 100, 0, -100, -P * 50].map((z) => glScreen(pre, [W / 2, H / 2, z]).depth);
    for (let i = 1; i < depths.length; i++) expect(depths[i]!).toBeGreaterThan(depths[i - 1]!);
    expect(depths[0]!).toBeGreaterThan(-1);
    expect(depths.at(-1)!).toBeLessThan(1);
  });
});
