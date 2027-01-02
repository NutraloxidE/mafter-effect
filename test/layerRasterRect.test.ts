import { describe, expect, it } from "vitest";
import { unionLayerRasterRect } from "../src/runtime/layerRasterRect";

describe("§27.12 unionLayerRasterRect", () => {
  it("(0,0) 始まりの子は従来と同じ矩形になる（solid/image 無回帰）", () => {
    expect(unionLayerRasterRect([{ x: 0, y: 0, w: 200, h: 100 }])).toEqual({ x: 0, y: 0, w: 200, h: 100 });
  });

  it("負のローカル原点（center/right 寄せ text の left<0）を含める", () => {
    // resolveTextLayout("TEST",48,...,"center") の bounds.minX=-60 相当。
    expect(unionLayerRasterRect([{ x: -60, y: 0, w: 120, h: 57.6 }])).toEqual({ x: -60, y: 0, w: 120, h: 58 });
  });

  it("小数は floor(min)/ceil(max) で外側に丸める", () => {
    // min=-0.4 → x=-1、max=99.8 → right=100、w=101。
    expect(unionLayerRasterRect([{ x: -0.4, y: 0.2, w: 100.2, h: 20.1 }])).toEqual({ x: -1, y: 0, w: 101, h: 21 });
  });

  it("複数 component は union する", () => {
    const r = unionLayerRasterRect([
      { x: 0, y: 0, w: 100, h: 50 },
      { x: -30, y: 10, w: 50, h: 90 },
    ]);
    expect(r).toEqual({ x: -30, y: 0, w: 130, h: 100 });
  });

  it("有効な箱が無ければ null・ゼロ寸法は無視", () => {
    expect(unionLayerRasterRect([])).toBeNull();
    expect(unionLayerRasterRect([{ x: 0, y: 0, w: 0, h: 10 }])).toBeNull();
    expect(unionLayerRasterRect([
      { x: 0, y: 0, w: 0, h: 0 },
      { x: 0, y: 0, w: 10, h: 10 },
    ])).toEqual({ x: 0, y: 0, w: 10, h: 10 });
  });
});
