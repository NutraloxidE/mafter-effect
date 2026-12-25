import { describe, expect, it } from "vitest";
import { readBenchParams } from "../src/bench/benchParams";
import { diffPixels, isUnstable, median } from "../src/bench/benchStats";

describe("gpu bench", () => {
  it("URL 引数の既定値と範囲外の値", () => {
    expect(readBenchParams("?bench=gpu")).toEqual({ tests: ["quads"], layers: 8, frames: 60, runs: 3, formats: ["webm", "mp4"] });
    expect(readBenchParams("?tests=video,x,filters,video&layers=9999&frames=abc&runs=-2&formats=mp4,exe,mp4"))
      .toEqual({ tests: ["video", "filters"], layers: 64, frames: 60, runs: 1, formats: ["mp4"] });
  });
  it("縁と内側の差を分ける", () => {
    const a = { data: new Uint8ClampedArray(8) };
    const b = { data: new Uint8ClampedArray([40, 0, 0, 0, 2, 0, 0, 0]) };
    expect(diffPixels([a], [b], [new Uint8Array([1, 0])])).toEqual({ edge: 40, inner: 2, mean: 5.25, overPct: 50 });
    expect(median([9, 1, 5])).toBe(5);
    expect([isUnstable([1529, 2562, 6452]), isUnstable([1662, 1549, 1679])]).toEqual([true, false]);
  });
});
