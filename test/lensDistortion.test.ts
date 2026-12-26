import { describe, expect, it } from "vitest";
import { lensMapping, lensSourceRadius, lensStageRatio, type LensOpts } from "../src/runtime/lensDistortion";
import { lensMaxShiftPx, lensPrimitives } from "../src/runtime/effectSvg";

const opts = (over: Partial<LensOpts> = {}): LensOpts => ({
  fieldOfView: 110, reverse: true, orientation: "horizontal", centerX: 0.5, centerY: 0.5, w: 1920, h: 1080, ...over,
});

/** MV リポジトリの lens-distortion.wgsl を 1 行ずつ移したもの。出力 px → 素材 px。範囲外は null。 */
function mvShader(o: LensOpts, px: number, py: number): [number, number] | null {
  const dims = [o.w, o.h] as const;
  const center = [o.centerX, o.centerY] as const;
  const axis = o.orientation === "diagonal" ? Math.hypot(...dims) : o.orientation === "vertical" ? o.h : o.w;
  let p = [(px / o.w - center[0]) * o.w / (axis * 0.5), (py / o.h - center[1]) * o.h / (axis * 0.5)] as [number, number];
  const amount = Math.abs(o.fieldOfView);
  const effective = amount > 170 ? 170 + 9.9 * (1 - Math.exp(-(amount - 170) / 9.9)) : amount;
  const half = (effective * Math.PI) / 180 * 0.5;
  const reverse = o.reverse !== o.fieldOfView < 0;
  const toPx = (x: number, y: number): [number, number] => [center[0] * o.w + x * axis * 0.5, center[1] * o.h + y * axis * 0.5];
  if (!reverse && amount > 170) {
    const angle = (amount * Math.PI) / 180 * 0.5;
    const radius = Math.hypot(...p);
    const margin = 1 - 0.002 * Math.min(1, angle);
    const k = radius > 1e-6 ? Math.atan(radius * angle * margin) / (angle * radius) : margin;
    return toPx(p[0] * k, p[1] * k);
  }
  if (half > 1e-5) {
    const reach = [Math.max(center[0], 1 - center[0]) * o.w / (axis * 0.5), Math.max(center[1], 1 - center[1]) * o.h / (axis * 0.5)] as const;
    const corner = Math.hypot(...reach);
    let low = 1;
    let high = reverse ? Math.max(1, corner * half / 1.5 + 1) : Math.tan(half) / half;
    const limit = 1 - 0.002 * Math.min(1, half);
    high = Math.max(high / limit, 1);
    for (let i = 0; i < 24; i++) {
      const zoom = (low + high) * 0.5;
      const r = corner / zoom;
      let safe = false;
      if (!reverse) safe = Math.tan(half) / (half * zoom) <= limit;
      else if (r * half < 1.5707962) safe = Math.tan(r * half) / (Math.tan(half) * corner) <= limit;
      if (safe) high = zoom;
      else low = zoom;
    }
    p = [p[0] / high, p[1] / high];
  }
  const radius = Math.hypot(...p);
  if (!(half > 1e-5 && radius > 1e-6)) return [px, py];
  if (reverse && radius * half >= 1.5707962) return null;
  const source = reverse ? Math.tan(radius * half) / Math.tan(half) : Math.atan(radius * Math.tan(half)) / half;
  return toPx(p[0] * source / radius, p[1] * source / radius);
}

const CASES: [string, LensOpts][] = [
  ["MV の README の値", opts()],
  ["MV のシーン 02 の開始", opts({ fieldOfView: -251.77 })],
  ["MV のシーン 02 の中央", opts({ fieldOfView: -70 })],
  ["170 度超の tan 側", opts({ fieldOfView: 400 })],
  ["逆向き・縦基準・中心ずらし", opts({ reverse: false, orientation: "vertical", centerX: 0.3, centerY: 0.8 })],
  ["対角基準", opts({ orientation: "diagonal", fieldOfView: 90 })],
  ["負の大きな値", opts({ fieldOfView: -1440 })],
];

describe("レンズの写像", () => {
  it.each(CASES)("MV の shader と同じ位置を読む: %s", (_, o) => {
    const m = lensMapping(o)!;
    const cx = o.centerX * o.w;
    const cy = o.centerY * o.h;
    for (const [x, y] of [[1, 1], [1919, 3], [700, 900], [960, 200], [1500, 541], [400, 1079]] as const) {
      const r = Math.hypot(x - cx, y - cy) / m.axisPx;
      const k = lensSourceRadius(m, r) / r;
      const expected = mvShader(o, x, y)!;
      expect(Math.abs(cx + (x - cx) * k - expected[0])).toBeLessThan(0.01);
      expect(Math.abs(cy + (y - cy) * k - expected[1])).toBeLessThan(0.01);
    }
  });

  it.each(CASES)("素材の外を読まない: %s", (_, o) => {
    const m = lensMapping(o)!;
    for (const [x, y] of [[0, 0], [o.w, 0], [0, o.h], [o.w, o.h]] as const) {
      const r = Math.hypot(x - o.centerX * o.w, y - o.centerY * o.h) / m.axisPx;
      expect(lensSourceRadius(m, r) / r).toBeLessThanOrEqual(1);
    }
  });

  it("FOV 0 は恒等", () => {
    expect(lensMapping(opts({ fieldOfView: 0 }))).toBeNull();
    expect(lensPrimitives(opts({ fieldOfView: 0 }))).toBe("");
  });
});

describe("SVG 版の段", () => {
  it.each(CASES)("順に掛けると元の写像になる: %s", (_, o) => {
    const m = lensMapping(o)!;
    const max = Math.hypot(Math.max(o.centerX, 1 - o.centerX) * o.w, Math.max(o.centerY, 1 - o.centerY) * o.h) / m.axisPx;
    const stages = [1, 2, 3, 4].map((k) => lensStageRatio(m, max, 4, k));
    for (const r of [0.05, 0.3, 0.7, 1].map((t) => t * max)) {
      // 最後の段の出力から逆にたどる。
      const source = stages.reduceRight((at, ratio) => at * ratio(at), r);
      expect(Math.abs(source - lensSourceRadius(m, r))).toBeLessThan(0.002);
    }
  });

  it("大きな変位は分け、小さな変位は 1 段で済ませる", () => {
    const count = (o: LensOpts): number => lensPrimitives(o).split("<feDisplacementMap").length - 1;
    expect(count(opts({ fieldOfView: -251.77 }))).toBe(4);
    expect(count(opts({ fieldOfView: 20 }))).toBe(1);
    expect(lensMaxShiftPx(opts({ fieldOfView: 20 }))).toBeLessThan(20);
  });
});
