// §27.3 opticsCompensation — MV リポジトリの resources/shared/lens-distortion.wgsl と同じ写像（純関数・INV-1）。
// GPU 版（gpuFilterShaders.ts）と SVG 版（effectSvg.ts）の共通の元。

export type LensOrientation = "horizontal" | "vertical" | "diagonal";

export interface LensOpts {
  fieldOfView: number;
  reverse: boolean;
  orientation: LensOrientation;
  /** 0..1。 */
  centerX: number;
  centerY: number;
  w: number;
  h: number;
}

/** 出力の半径 r（`axisPx` を 1 とする）→ 素材の半径 `fn(r·a)·b`。 */
export interface LensMapping {
  fn: "atan" | "tan";
  a: number;
  b: number;
  axisPx: number;
}

const EXTENDED_FROM_DEG = 170;
/** tan の極の手前。MV の shader と同じ値。 */
const POLE = 1.5707962;

export function lensOrientation(value: unknown): LensOrientation {
  return value === "vertical" || value === "diagonal" ? value : "horizontal";
}

/** 歪みが無いときは null。 */
export function lensMapping(opts: LensOpts): LensMapping | null {
  const { w, h } = opts;
  const axis = opts.orientation === "diagonal" ? Math.hypot(w, h) : opts.orientation === "vertical" ? h : w;
  const axisPx = axis / 2;
  const amount = Math.abs(opts.fieldOfView);
  const reverse = opts.reverse !== opts.fieldOfView < 0;
  const effective = amount > EXTENDED_FROM_DEG
    ? EXTENDED_FROM_DEG + 9.9 * (1 - Math.exp(-(amount - EXTENDED_FROM_DEG) / 9.9))
    : amount;
  const half = (effective * Math.PI) / 360;
  if (!(half > 1e-5)) return null;
  if (!reverse && amount > EXTENDED_FROM_DEG) {
    const angle = (amount * Math.PI) / 360;
    return { fn: "atan", a: angle * (1 - 0.002 * Math.min(1, angle)), b: 1 / angle, axisPx };
  }
  const limit = 1 - 0.002 * Math.min(1, half);
  const tan = Math.tan(half);
  if (!reverse) return { fn: "atan", a: tan / (tan / half / limit), b: 1 / half, axisPx };

  // 最も遠い隅が素材の中に収まる最小の倍率。
  const reachX = (Math.max(opts.centerX, 1 - opts.centerX) * w) / axisPx;
  const reachY = (Math.max(opts.centerY, 1 - opts.centerY) * h) / axisPx;
  const corner = Math.hypot(reachX, reachY);
  let low = 1;
  let high = Math.max((corner * half) / 1.5 + 1, 1) / limit;
  for (let i = 0; i < 24; i++) {
    const zoom = (low + high) / 2;
    const angle = (corner / zoom) * half;
    if (angle < POLE && Math.tan(angle) / (tan * corner) <= limit) high = zoom;
    else low = zoom;
  }
  return { fn: "tan", a: half / high, b: 1 / tan, axisPx };
}

export function lensSourceRadius(m: LensMapping, r: number): number {
  return (m.fn === "atan" ? Math.atan(r * m.a) : Math.tan(r * m.a)) * m.b;
}

/**
 * 写像を `count` 段に分けた k 段目（1..count）の「素材の半径 / 出力の半径」を返す関数。
 * 1 段目から順に絵へ掛けると、全体で元の写像になる。
 */
export function lensStageRatio(m: LensMapping, maxRadius: number, count: number, k: number): (r: number) => number {
  // 途中の写像は比の t 乗。単調で、各段の変位の大きさが揃いやすい。
  const partial = (r: number, t: number): number => (r <= 0 ? 0 : r * (lensSourceRadius(m, r) / r) ** t);
  const from = (k - 1) / count;
  const to = k / count;
  const inverse = (y: number): number => {
    let low = 0;
    let high = Math.max(maxRadius, y);
    for (let i = 0; i < 32; i++) {
      const mid = (low + high) / 2;
      if (partial(mid, from) < y) low = mid;
      else high = mid;
    }
    return (low + high) / 2;
  };
  const steps = 512;
  const table = new Float64Array(steps + 2);
  for (let i = 1; i < table.length; i++) {
    const r = (i / steps) * maxRadius;
    table[i] = inverse(partial(r, to)) / r;
  }
  table[0] = table[1]!;
  return (r) => {
    const x = Math.min(steps, Math.max(0, (r / maxRadius) * steps));
    const i = Math.floor(x);
    return table[i]! + (x - i) * (table[i + 1]! - table[i]!);
  };
}
