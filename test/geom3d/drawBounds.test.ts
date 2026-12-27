import { describe, expect, it } from "vitest";
import { geom3DDrawBounds, perspectivePixelMvp } from "../../src/runtime/geom3d/geom3dDomApply";
import type { Geom3DDraw } from "../../src/runtime/geom3d/geom3dGl";
import { identity, multiply, translation, type Mat4 } from "../../src/runtime/mat4";

const W = 200;
const H = 100;
const P = 100;
// 既定カメラと同じ配置（z=0 の面が等倍）。
const project = (world: Mat4) => multiply(perspectivePixelMvp(W, H, P), world);

function box(world: Mat4, opacity = 1): Geom3DDraw {
  return {
    mesh: {
      positions: new Float32Array([0, 0, 0, 20, 10, 0, 20, 0, 0]),
      normals: new Float32Array(9),
      faceGroup: new Uint8Array(3),
      indices: new Uint32Array([0, 1, 2]),
      vertexCount: 3,
      triangleCount: 1,
    },
    mvp: project(world),
    normalMatrix: identity(),
    baseColor: [1, 1, 1, 1],
    lightDirWorld: [0, 0, -1],
    ambient: 1,
    opacity,
    clearDepth: true,
  };
}

describe("geom3DDrawBounds (§5.5f-2)", () => {
  it("写る範囲を 1px の余白つきで返す", () => {
    const b = geom3DDrawBounds([box(translation(50, 40, 0))], W, H)!;
    expect(b.x).toBeLessThanOrEqual(49);
    expect(b.y).toBeLessThanOrEqual(39);
    expect(b.x + b.w).toBeGreaterThanOrEqual(71);
    expect(b.y + b.h).toBeGreaterThanOrEqual(51);
    expect(b.w).toBeLessThanOrEqual(24);
  });

  it("comp の外へはみ出した分は切り、完全に外なら null", () => {
    const b = geom3DDrawBounds([box(translation(190, 95, 0))], W, H)!;
    expect(b.x + b.w).toBe(W);
    expect(b.y + b.h).toBe(H);
    expect(geom3DDrawBounds([box(translation(500, 40, 0))], W, H)).toBeNull();
    expect(geom3DDrawBounds([box(translation(50, 40, 0), 0)], W, H)).toBeNull();
  });

  it("視点より手前に来る頂点があれば全面にする", () => {
    expect(geom3DDrawBounds([box(translation(50, 40, P + 1))], W, H)).toMatchObject({ x: 0, y: 0, w: W, h: H });
  });
});
