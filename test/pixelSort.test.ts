import { describe, expect, it } from "vitest";
import {
  PIXEL_SORT_METRICS,
  blockAverage,
  isPixelSortIdentity,
  luminance,
  pixelSortMetric,
  processPixelSort,
  type PixelSortParams,
} from "../src/runtime/pixelSort";
import { parsePixelSortParams } from "../src/runtime/pixelSortParams";
import { seededRandom } from "../src/runtime/exprHelpers";
import type { RasterBuffer } from "../src/runtime/plugin";

const defaults = parsePixelSortParams({});

/** 範囲に入る連なりが長短まざる画。 */
function noise(width: number, height: number): RasterBuffer {
  const rng = seededRandom(7);
  const data = new Uint8ClampedArray(width * height * 4).map(() => Math.floor(rng() * 256));
  return { data, width, height };
}

/** 1 行の灰色。 */
function row(values: number[]): RasterBuffer {
  return { data: new Uint8ClampedArray(values.flatMap((v) => [v, v, v, 255])), width: values.length, height: 1 };
}
const reds = (buf: RasterBuffer): number[] => Array.from(buf.data).filter((_, i) => i % 4 === 0);

/** MV リポジトリの tests/pixel-sort.mjs にある reference() と同じ手順（画素ごとに配列を作る素直な版）。 */
function reference({ data, width, height }: RasterBuffer, p: PixelSortParams): number[] {
  const output = Array.from(data);
  const vertical = p.direction === "vertical";
  const length = vertical ? height : width;
  for (let line = 0; line < (vertical ? width : height); line++) {
    const at = (i: number): number => 4 * (vertical ? i * width + line : line * width + i);
    const metric = (o: number, m: PixelSortParams["sortKey"]): number => pixelSortMetric(data[o]!, data[o + 1]!, data[o + 2]!, m);
    const eligible = (i: number): boolean => {
      const value = Math.fround(metric(at(i), p.maskMetric));
      return value >= Math.fround(p.thresholdLow) && value <= Math.fround(p.thresholdHigh);
    };
    for (let i = 0; i < length;) {
      if (!eligible(i)) { i++; continue; }
      const start = i;
      while (i < length && eligible(i)) i++;
      const run = Array.from({ length: i - start }, (_, k) => {
        const key = Math.round(1023 * metric(at(start + k), p.sortKey));
        return { o: at(start + k), key: p.reverse ? 1023 - key : key };
      }).sort((a, b) => a.key - b.key);
      run.forEach(({ o }, k) => {
        for (let c = 0; c < 3; c++) {
          output[at(start + k) + c] = Math.round(data[at(start + k) + c]! * (1 - p.mix) + data[o + c]! * p.mix);
        }
      });
    }
  }
  return output;
}

describe("pixelSort (§27.3・MV と同じ並べ替え)", () => {
  it("既定値は MV の PIXEL_SORT_DEFAULTS と同じ", () => {
    expect(defaults).toEqual({
      direction: "vertical", sortKey: "luma", maskMetric: "luma",
      thresholdLow: 0.3, thresholdHigh: 0.85, reverse: false, mix: 1,
    });
  });

  it("luminance matches BT.709 weights", () => {
    expect(luminance(255, 255, 255)).toBeCloseTo(1, 5);
    expect(luminance(0, 0, 0)).toBeCloseTo(0, 5);
  });

  it("MV の参照実装と全画素が一致する", () => {
    const input = noise(41, 67);
    for (const direction of ["vertical", "horizontal"] as const) {
      for (const metric of PIXEL_SORT_METRICS) {
        for (const extra of [{}, { reverse: true }, { mix: 0.4 }, { thresholdLow: 0, thresholdHigh: 1 }]) {
          const p: PixelSortParams = { ...defaults, direction, sortKey: metric, maskMetric: "luma", ...extra };
          expect(Array.from(processPixelSort(input, p).data)).toEqual(reference(input, p));
          const q: PixelSortParams = { ...p, sortKey: "luma", maskMetric: metric };
          expect(Array.from(processPixelSort(input, q).data)).toEqual(reference(input, q));
        }
      }
    }
  });

  it("範囲外の画素は動かず、連なりをそこで切る", () => {
    const p: PixelSortParams = { ...defaults, direction: "horizontal", thresholdLow: 0.2, thresholdHigh: 0.8 };
    expect(reds(processPixelSort(row([200, 100, 0, 150, 60, 255, 90]), p))).toEqual([100, 200, 0, 60, 150, 255, 90]);
    expect(reds(processPixelSort(row([100, 200, 0]), { ...p, reverse: true }))).toEqual([200, 100, 0]);
  });

  it("alpha は元の位置に残る", () => {
    const input = noise(16, 16);
    const out = processPixelSort(input, { ...defaults, thresholdLow: 0, thresholdHigh: 1 });
    const alphas = (b: RasterBuffer): number[] => Array.from(b.data).filter((_, i) => i % 4 === 3);
    expect(alphas(out)).toEqual(alphas(input));
  });

  it("恒等: mix 0 と、下限が上限を超えるとき", () => {
    expect(isPixelSortIdentity({ ...defaults, mix: 0 })).toBe(true);
    expect(isPixelSortIdentity({ ...defaults, thresholdLow: 0.5, thresholdHigh: 0.3 })).toBe(true);
    expect(isPixelSortIdentity(defaults)).toBe(false);
  });

  it("旧版の param だけを持つ既存データも読める", () => {
    expect(parsePixelSortParams({ sortingMode: "random", thresholdLow: 0.1, thresholdHigh: 0.6, angle: 90, sortBlocks: 4 }))
      .toEqual({ ...defaults, thresholdLow: 0.1, thresholdHigh: 0.6 });
  });

  it("blockAverage averages partial edge blocks", () => {
    const data = new Uint8ClampedArray([
      0, 0, 0, 255, 100, 0, 0, 255, 200, 0, 0, 255,
      50, 0, 0, 255, 150, 0, 0, 255, 250, 0, 0, 255,
    ]);
    const output = blockAverage({ data, width: 3, height: 2 }, 2);
    expect(Array.from(output.data.slice(0, 4))).toEqual([75, 0, 0, 255]);
    expect(Array.from(output.data.slice(4, 8))).toEqual([75, 0, 0, 255]);
    expect(Array.from(output.data.slice(8, 12))).toEqual([225, 0, 0, 255]);
  });
});
