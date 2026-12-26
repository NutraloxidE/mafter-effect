import { describe, expect, it } from "vitest";
import { boxBlurKernel, downscaledBlur, gaussBlurKernel, GPU_FILTER_EFFECTS, gpuFilterOps, gradientLut, linearTaps } from "../src/runtime/compositor/gpuFilters";
import { registerBuiltinEffects } from "../src/runtime/builtinEffects";
import { globalPluginRegistry } from "../src/runtime/pluginRegistry";
import type { ResolvedEffect } from "../src/runtime/resolved";

const effect = (type: string, props: Record<string, unknown> = {}): ResolvedEffect =>
  ({ type, enabled: true, props }) as unknown as ResolvedEffect;

const SIZE = { w: 1920, h: 1080 };

describe("gpuFilterOps", () => {
  it("対応 effect を順序どおり変換する", () => {
    const ops = gpuFilterOps([
      effect("chromaSplit", { amount: 2, angle: 0, mode: "rb" }),
      effect("gradientMap", { preset: "cyber", amount: 0.3 }),
      effect("mosaicLite", { blockSize: 10.4 }),
      effect("blur", { blurriness: 6 }),
    ], SIZE);
    expect(ops?.map((o) => o.kind)).toEqual(["chroma", "gradient", "mosaic", "blur"]);
    expect(ops?.[0]).toMatchObject({ dx: 2, dy: 0, screen: true });
    expect(ops?.[2]).toEqual({ kind: "mosaic", block: 10 });
  });

  it("未対応 effect が混ざると chain ごと null", () => {
    expect(gpuFilterOps([effect("blur", { blurriness: 6 }), effect("pixelSorter")], SIZE)).toBeNull();
  });

  it("一覧にある effect はすべて変換でき、それ以外の builtin は pixelSorter だけ", () => {
    for (const type of GPU_FILTER_EFFECTS) expect(gpuFilterOps([effect(type)], SIZE), type).not.toBeNull();
    registerBuiltinEffects();
    const others = globalPluginRegistry.listEffects().map((d) => d.type).filter((t) => !GPU_FILTER_EFFECTS.has(t));
    expect(others).toEqual(["pixelSorter"]);
  });
});

describe("blur kernel", () => {
  const total = (k: number[]) => k.reduce((s, v, i) => s + (i === 0 ? v : 2 * v), 0);
  it("合計は 1", () => {
    for (const s of [2, 6, 43]) expect(total(boxBlurKernel(s))).toBeCloseTo(1, 9);
    for (const s of [0.2, 1.5]) expect(total(gaussBlurKernel(s))).toBeCloseTo(1, 9);
  });
  it("2 画素を 1 回で読む組にしても重みの合計は 1", () => {
    for (const s of [2, 6, 12]) {
      const taps = linearTaps(boxBlurKernel(s));
      let sum = taps[1]!;
      for (let i = 3; i < taps.length; i += 2) sum += 2 * taps[i]!;
      expect(sum).toBeCloseTo(1, 5);
    }
  });
  it("縮小 blur の分散の合計は元の sigma と一致する", () => {
    for (const s of [65, 125, 500]) {
      const d = downscaledBlur(s);
      const own = (d.factor ** 2 - 1) / 12 + d.factor ** 2 / 6;
      expect(Math.sqrt((d.sigma * d.factor) ** 2 + own)).toBeCloseTo(s, 6);
    }
  });
});

it("gradientLut は端点が stop と一致する", () => {
  const lut = gradientLut({ r: "0 1", g: "1 0", b: "0.5 0.5" });
  expect([...lut.slice(0, 4)]).toEqual([0, 255, 127, 255]);
  expect([...lut.slice(-4)]).toEqual([255, 0, 127, 255]);
});
