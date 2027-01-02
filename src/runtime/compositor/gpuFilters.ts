// §27.14 — builtin effect を WebGL2 の画面 1 回ずつの pass で掛ける（背面を CPU へ読み戻さない）。
//
// 式と乱数の列は CSS/SVG 版（builtinEffects.ts / effectSvg.ts）と同じ。画素の一致は求めず、軽さを優先する。
// 中間 texture は premultiplied RGBA8 / bottom-origin（accumulator と同じ）。式の中だけ top-origin で扱う。

import type { RGBA } from "../../core/schema";
import {
  chromaOffsetPx,
  displaceNeutralBiasPx,
  ditherEffectiveReveal,
  evolutionToOffsetPx,
  fastSmoothPx,
  FRACTAL_NOISE_G_BIAS_INTERCEPT,
  glitchSliceDisplaceCodes,
  gradientMapTable,
  lightPixelSortStrips,
  linearWipeGradientCoords,
  MOSAIC_TILE_MAX_DIM,
  MOSAIC_TILE_MIN_DIM,
  phaseToSeed,
  pixelStretchDisplaceCodes,
  sizeToFrequency,
  type DisplaceCodes,
} from "../effectSvg";
import { lensOptsFromProps, thresholdTransfer } from "../builtinEffects";
import { ditherVisibleAt, normalizeDitherPattern } from "../ditherMask";
import { lensMapping } from "../lensDistortion";
import type { ResolvedEffect } from "../resolved";
import { FILTER_FRAGMENTS, FILTER_VERTEX, type FilterPassName } from "./gpuFilterShaders";
import { fractalNoiseTable, NOISE_TABLE_HEIGHT, NOISE_TABLE_WIDTH, stitchNoise } from "./fractalNoise";

interface FilterLut {
  key: string;
  w: number;
  h: number;
  /** 1 画素あたりの値の数で形式が決まる（1 = R8、2 = RG32F）。 */
  data: () => Uint8Array | Float32Array;
}

/** shader 1 回で済む effect。`scale` は描画先の縮尺（レイヤーの 1px が何 px か）。 */
export interface GpuPassOp {
  kind: "pass";
  pass: FilterPassName;
  floats: Readonly<Record<string, readonly number[]>>;
  ints?: Readonly<Record<string, readonly number[]>>;
  lut?: FilterLut;
  /** レイヤーの矩形を基準に決まる（外側に余白を足せない）。 */
  bounded: boolean;
  scale: number;
}

export type GpuFilterOp =
  | { kind: "blur"; sigma: number }
  /** `subpixel` = 整数 px に丸めずにずらす（縮小して描くプレビュー用）。 */
  | { kind: "chroma"; dx: number; dy: number; screen: boolean; subpixel?: boolean }
  | { kind: "gradient"; amount: number; table: { r: string; g: string; b: string } }
  | { kind: "mosaic"; block: number }
  | { kind: "average"; block: number; straightExact?: boolean }
  | { kind: "glow"; slope: number; intercept: number; sigma: number; intensity: number; tint: RGBA }
  /** 1 軸だけに依存する変位。`shift` は変位の後に全体をずらす整数 px。`scale` は描画先の縮尺（元の 1px が何 px か）。 */
  | { kind: "displace"; map: DisplaceCodes; codeAxis: "x" | "y"; moveAxis: "x" | "y"; shift: number; scale: number }
  | GpuPassOp;

/** effect を掛ける範囲（px）と時刻。 */
export interface GpuFilterContext {
  w: number;
  h: number;
  frame?: number;
  layerOpacity?: number;
}

/** GPU で描ける builtin effect。plugin の effect と pixelSorter は従来経路で描く。 */
export const GPU_FILTER_EFFECTS: ReadonlySet<string> = new Set([
  "blur", "tint", "posterize", "chromaSplit", "gradientMap", "noiseGrain", "hyperGlow", "scanlines",
  "wave", "ripple", "turbulentDisplace", "opticsCompensation", "linearWipe", "angularWipe", "ditherDissolve",
  "mosaic", "pixelSortLite", "mosaicLite", "fastWave", "fastRipple", "fastTurbulentDisplace", "glitchSlice", "pixelStretch",
]);

/** これを超える blur は縮小してから掛ける（1 画素あたりの読み出し数を抑える）。 */
export const MAX_FULL_RES_SIGMA = 12;
/** Chrome の box 近似は sigma 2 以上。それ未満は gauss。 */
export const BOX_MIN_SIGMA = 2;

const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

function color(v: unknown, fallback: number): RGBA {
  const o = typeof v === "object" && v !== null ? (v as Partial<RGBA>) : {};
  return { r: num(o.r, fallback), g: num(o.g, fallback), b: num(o.b, fallback), a: 1 };
}

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
const unit = (v: unknown, fallback: number): number => clamp(num(v, fallback), 0, 1);
const flag = (v: boolean): readonly number[] => [v ? 1 : 0];
const degToRad = (deg: number): number => (deg * Math.PI) / 180;
const STRETCH_DIRECTIONS = ["right", "left", "down", "up"] as const;

function pass(
  name: FilterPassName,
  floats: GpuPassOp["floats"],
  rest: { ints?: GpuPassOp["ints"]; lut?: FilterLut; bounded?: boolean } = {},
): GpuPassOp {
  return { kind: "pass", pass: name, floats, bounded: true, scale: 1, ...rest };
}

interface NoiseOpts {
  freqX: number;
  freqY: number;
  seed: number;
  octaves: number;
  /** 継ぎ目を合わせる範囲（px）。 */
  stitch: { w: number; h: number } | null;
}

function noisePass(name: FilterPassName, n: NoiseOpts, floats: GpuPassOp["floats"], ints: GpuPassOp["ints"] = {}): GpuPassOp {
  const { freqX, freqY, cells } = stitchNoise(n.freqX, n.freqY, n.stitch);
  return pass(name, { ...floats, uFreq: [freqX, freqY] }, {
    ints: { ...ints, uOctaves: [n.octaves], uStitch: cells },
    lut: { key: `n${n.seed}`, w: NOISE_TABLE_WIDTH, h: NOISE_TABLE_HEIGHT, data: () => fractalNoiseTable(n.seed) },
  });
}

function turbulence(n: NoiseOpts, scalePx: number, offsetX: number, offsetY: number): GpuPassOp {
  return noisePass("turbulence", n, {
    uScale: [scalePx], uBias: [0, FRACTAL_NOISE_G_BIAS_INTERCEPT], uOffset: [offsetX, offsetY],
  });
}

/** Fast 系の noise map の平滑化（省いている）が弱める分の振幅の比。 */
function fastAttenuation(featurePx: number, antiAlias: unknown): number {
  const sigma = fastSmoothPx(featurePx) + (antiAlias === true ? 1 : 0);
  return Math.exp(-12 * (sigma / Math.max(1, featurePx)) ** 2);
}

/** effect 1 個を op 列へ。何も掛からないときは空、GPU 版が無ければ null。既定値と丸めは各 EffectDef.apply と同じ。 */
function effectOps({ type, props }: ResolvedEffect, ctx: GpuFilterContext): GpuFilterOp[] | null {
  const w = Math.max(1, Math.round(ctx.w));
  const h = Math.max(1, Math.round(ctx.h));
  const quality = clamp(num(props["quality"], 1), 0.1, 1);
  const center = (): [number, number] => [unit(props["centerX"], 0.5) * w, unit(props["centerY"], 0.5) * h];
  switch (type) {
    case "blur": {
      const sigma = Math.max(0, num(props["blurriness"], 0));
      return sigma > 0 ? [{ kind: "blur", sigma }] : [];
    }
    case "chromaSplit": {
      const { dx, dy } = chromaOffsetPx(Math.max(0, num(props["amount"], 4)), num(props["angle"], 0));
      return [{ kind: "chroma", dx, dy, screen: (props["mode"] ?? "rgb") !== "rgb" }];
    }
    case "gradientMap": {
      const preset = typeof props["preset"] === "string" ? props["preset"] : "thermal";
      return [{
        kind: "gradient",
        amount: unit(props["amount"], 1),
        table: gradientMapTable(preset, num(props["phase"], 0), color(props["colorA"], 0), color(props["colorB"], 1)),
      }];
    }
    case "tint": {
      const amount = unit(props["amount"], 1);
      const black = color(props["mapBlack"], 0);
      const white = color(props["mapWhite"], 1);
      if (amount === 0) return [];
      return [pass("tint", {
        uAmount: [amount], uBlack: [black.r, black.g, black.b], uWhite: [white.r, white.g, white.b],
      }, { bounded: false })];
    }
    case "posterize":
      return [pass("posterize", { uLevels: [Math.max(2, Math.round(num(props["levels"], 6)))] }, { bounded: false })];
    case "noiseGrain": {
      const amount = unit(props["amount"], 0.15);
      if (amount === 0) return [];
      const base = Math.max(0, Math.floor(num(props["seed"], 0))) % 10000;
      const freq = 1 / clamp(num(props["size"], 1), 0.5, 8);
      return [noisePass("grain", {
        freqX: freq, freqY: freq, octaves: 1, stitch: { w, h },
        seed: props["animated"] === true ? (base + Math.floor(ctx.frame ?? 0)) % 65536 : base,
      }, { uAmount: [amount] }, { uMono: flag(props["monochrome"] !== false) })];
    }
    case "scanlines": {
      const opacity = unit(props["opacity"], 0.35);
      if (opacity === 0) return [];
      const period = clamp(Math.round(num(props["lineHeight"], 3)), 1, 64);
      return [pass("scanlines", {
        uPeriod: [period],
        uDark: [Math.min(period, Math.round(period * clamp(num(props["duty"], 0.5), 0.05, 0.95)))],
        uGray: [1 - opacity],
        uPhase: [(num(props["phase"], 0) / 360) * period],
      }, { ints: { uVertical: flag(props["direction"] === "vertical") } })];
    }
    case "hyperGlow": {
      const radius = Math.max(0, num(props["radius"], 24));
      const intensity = Math.max(0, num(props["intensity"], 1.5));
      if (radius === 0 || intensity === 0) return [];
      return [{
        kind: "glow",
        ...thresholdTransfer(unit(props["threshold"], 0.7)),
        sigma: radius * quality,
        intensity,
        tint: color(props["tint"], 1),
      }];
    }
    case "mosaicLite": {
      const block = Math.max(1, Math.round(num(props["blockSize"], 16)));
      return block > 1 ? [{ kind: "mosaic", block }] : [];
    }
    case "mosaic": {
      const block = Math.max(1, Math.round(num(props["blockSize"], 16)));
      return block > 1 ? [{ kind: "average", block }] : [];
    }
    case "opticsCompensation": {
      const lens = lensOptsFromProps(props, w, h);
      const m = lensMapping(lens);
      if (!m) return [];
      return [pass("lens", {
        uCenter: [lens.centerX * w, lens.centerY * h], uAxisPx: [m.axisPx], uA: [m.a], uB: [m.b],
      }, { ints: { uTan: flag(m.fn === "tan") } })];
    }
    case "wave": {
      const amplitude = Math.max(0, num(props["amplitude"], 0));
      if (amplitude === 0) return [];
      return [pass("wave", {
        uAmplitude: [amplitude],
        uWavelength: [Math.max(1, num(props["wavelength"], 50))],
        uPhase: [degToRad(num(props["phase"], 0))],
      }, { ints: { uVertical: flag(props["direction"] === "vertical") } })];
    }
    case "ripple": {
      const amplitude = Math.max(0, num(props["amplitude"], 0));
      if (amplitude === 0) return [];
      return [pass("ripple", {
        uCenter: center(),
        uRadius: [Math.max(1, num(props["radius"], 100))],
        uAmplitude: [amplitude],
        uFrequency: [Math.max(0.1, num(props["frequency"], 5))],
      })];
    }
    case "turbulentDisplace":
    case "fastTurbulentDisplace": {
      const amount = Math.max(0, num(props["amount"], 0));
      if (amount === 0) return [];
      const fast = type === "fastTurbulentDisplace";
      const size = Math.max(1, num(props["size"], 100));
      const complexity = clamp(Math.round(num(props["complexity"], 2)), 1, 6);
      const pan = evolutionToOffsetPx(num(props["evolution"], 0), size);
      const freq = sizeToFrequency(size);
      return [turbulence({
        freqX: freq, freqY: freq, stitch: { w, h },
        seed: Math.max(0, Math.floor(num(props["randomSeed"], 0))) % 4096,
        octaves: fast ? Math.min(2, complexity) : Math.max(1, Math.round(complexity * quality)),
      }, amount * (fast ? fastAttenuation(size, props["antiAlias"]) : 1),
      num(props["offsetX"], 0) + pan.dx, num(props["offsetY"], 0) + pan.dy)];
    }
    case "fastWave": {
      const amplitude = Math.max(0, num(props["amplitude"], 0));
      if (amplitude === 0) return [];
      const lambda = Math.max(1, num(props["wavelength"], 50));
      const vertical = props["direction"] === "vertical";
      const pan = (num(props["phase"], 0) / 360) * lambda;
      const along = 1 / lambda;
      const across = along / 4;
      return [turbulence({
        freqX: vertical ? across : along, freqY: vertical ? along : across, seed: 1, octaves: 1, stitch: null,
      }, 2 * amplitude * fastAttenuation(lambda, props["antiAlias"]), vertical ? 0 : pan, vertical ? pan : 0)];
    }
    case "fastRipple": {
      const amplitude = Math.max(0, num(props["amplitude"], 0));
      if (amplitude === 0) return [];
      const freq = Math.max(0.1, num(props["frequency"], 5)) / Math.max(1, num(props["radius"], 100));
      const [cx, cy] = center();
      // SVG 版の生成域（パンしても足りるように片側 0.5·w + 2 px 広げたもの）と同じ周期にする。
      const stitch = { w: w + 2 * Math.ceil(0.5 * w + 2), h: h + 2 * Math.ceil(0.5 * h + 2) };
      return [turbulence(
        { freqX: freq, freqY: freq, seed: 7, octaves: 1, stitch },
        2 * amplitude * fastAttenuation(1 / freq, props["antiAlias"]), cx - w / 2, cy - h / 2,
      )];
    }
    case "linearWipe": {
      const completion = num(props["completion"], 0);
      if (completion <= 0) return [];
      const { x1, y1, x2, y2 } = linearWipeGradientCoords(num(props["angle"], 0), w, h);
      const length = Math.max(1e-6, Math.hypot(x2 - x1, y2 - y1));
      const nx = (x2 - x1) / length;
      const ny = (y2 - y1) / length;
      const end = completion >= 1 ? -1e6 : x1 * nx + y1 * ny + (1 - completion) * length;
      return [pass("linearWipe", { uFeather: [Math.max(0, num(props["feather"], 0))], uLayer: [w, h], uEdge: [nx, ny, end] })];
    }
    case "angularWipe": {
      const completion = num(props["completion"], 0);
      if (completion <= 0) return [];
      const feather = [Math.max(0, num(props["feather"], 0))];
      if (completion >= 1) return [pass("linearWipe", { uFeather: feather, uLayer: [w, h], uEdge: [1, 0, -1e6] })];
      return [pass("angularWipe", {
        uFeather: feather, uLayer: [w, h], uCenter: center(),
        uSector: [degToRad(num(props["startAngle"], 0) - 90), completion * 2 * Math.PI],
      })];
    }
    case "ditherDissolve": {
      const reveal = ditherEffectiveReveal(ctx.layerOpacity ?? 1, num(props["completion"], 0));
      if (reveal >= 1) return [];
      const pattern = normalizeDitherPattern(props["pattern"]);
      const size = pattern === "blueNoise" ? 64 : 8;
      return [pass("dither", {}, {
        lut: {
          key: `d${pattern}${reveal}`, w: size, h: size,
          data: () => Uint8Array.from({ length: size * size }, (_, i) =>
            (ditherVisibleAt(pattern, i % size, Math.floor(i / size), reveal) ? 255 : 0)),
        },
      })];
    }
    case "pixelSortLite": {
      const length = Math.max(0, Math.round(num(props["streakLength"], 64)));
      const intensity = unit(props["intensity"], 1);
      if (length === 0 || intensity === 0) return [];
      const threshold = unit(props["threshold"], 0.5);
      const width = clamp(Math.round(num(props["stripWidth"], 8)), 1, 64);
      const phase = num(props["phase"], 0);
      const slope = threshold >= 1 ? 100 : 1 / Math.max(0.001, 1 - threshold);
      const strips = (): Uint8Array => lightPixelSortStrips(threshold, width, intensity, phase, w, h);
      return [pass("strips", {
        uLayer: [w, h], uAngle: [degToRad(num(props["angle"], 90))], uWidth: [width], uScale: [2 * length],
        uGate: [slope, threshold >= 1 ? -100 : -threshold * slope],
      }, {
        lut: {
          key: `s${threshold}|${width}|${intensity}|${phaseToSeed(phase)}|${w}|${h}`,
          w: Math.max(1, Math.ceil(Math.max(w, h) / width)), h: 1, data: strips,
        },
      })];
    }
    case "glitchSlice": {
      const density = unit(props["intensity"], 0.5);
      const maxShift = Math.max(0, num(props["maxShift"], 60));
      if (density === 0 || maxShift === 0) return [];
      const map = glitchSliceDisplaceCodes({
        w, h, density, maxShift,
        sliceHeight: num(props["sliceHeight"], 24),
        seed: num(props["seed"], 0),
        evolution: num(props["evolution"], 0),
      });
      return [{ kind: "displace", map, codeAxis: "y", moveAxis: "x", shift: 0, scale: 1 }];
    }
    case "pixelStretch": {
      const length = Math.max(0, num(props["length"], 300));
      if (length === 0) return [];
      const { horiz, stage1, stage2 } = pixelStretchDisplaceCodes({
        w, h, length,
        direction: STRETCH_DIRECTIONS.find((d) => d === props["direction"]) ?? "right",
        linePos: num(props["linePos"], 0.5),
        density: num(props["density"], 1),
        lineBias: num(props["lineBias"], 0),
      });
      const axis = horiz ? "x" : "y";
      const shift = Math.floor(displaceNeutralBiasPx(stage1.scale + (stage2?.scale ?? 0)) + 0.5);
      const stages = stage2 ? [stage1, stage2] : [stage1];
      return stages.map((map, i) => ({
        kind: "displace", map, codeAxis: axis, moveAxis: axis, shift: i === stages.length - 1 ? shift : 0, scale: 1,
      }));
    }
    default:
      return null;
  }
}

/** effect 列を GPU op 列へ。1 つでも GPU 版が無ければ null（chain ごと従来経路へ）。 */
export function gpuFilterOps(effects: readonly ResolvedEffect[], ctx: GpuFilterContext): GpuFilterOp[] | null {
  const ops: GpuFilterOp[] = [];
  for (const effect of effects) {
    if (!effect.enabled) continue;
    const own = effectOps(effect, ctx);
    if (!own) return null;
    ops.push(...own);
  }
  return ops;
}

/** レイヤーの矩形を基準に決まる op か（外側に余白を足すと模様や中心がずれる）。 */
export function isBoundedOp(op: GpuFilterOp): boolean {
  return op.kind === "pass" ? op.bounded : op.kind === "mosaic" || op.kind === "average" || op.kind === "displace";
}

/** 縮小した描画先に掛けるため、px 単位の量を `k` 倍にする。 */
export function scaleFilterOps(ops: readonly GpuFilterOp[], k: number): GpuFilterOp[] {
  if (k === 1) return [...ops];
  return ops.map((op): GpuFilterOp => {
    switch (op.kind) {
      case "blur":
      case "glow": return { ...op, sigma: op.sigma * k };
      case "chroma": return { ...op, dx: op.dx * k, dy: op.dy * k, subpixel: true };
      case "mosaic":
      case "average": return { ...op, block: Math.max(1, op.block * k) };
      case "displace":
      case "pass": return { ...op, scale: k };
      case "gradient": return op;
    }
  });
}

/** effect が効く範囲の外側に必要な余白（px）。mosaic と変位は region の中だけで完結する。 */
export function gpuFilterPadding(ops: readonly GpuFilterOp[]): number {
  let pad = 0;
  for (const op of ops) {
    if (op.kind === "blur" || op.kind === "glow") pad += Math.ceil(op.sigma * 3);
    else if (op.kind === "chroma") pad += Math.ceil(Math.hypot(op.dx, op.dy));
  }
  return pad;
}

/** Skia の 3 重 box と同じ離散 kernel（中心から片側）。 */
export function boxBlurKernel(sigma: number): number[] {
  const width = Math.max(1, Math.floor((sigma * 3 * Math.sqrt(2 * Math.PI)) / 4 + 0.5));
  const box = (n: number): number[] => new Array<number>(n).fill(1 / n);
  const convolve = (a: number[], b: number[]): number[] => {
    const out = new Array<number>(a.length + b.length - 1).fill(0);
    a.forEach((x, i) => b.forEach((y, j) => { out[i + j]! += x * y; }));
    return out;
  };
  const full = convolve(convolve(box(width), box(width)), box(width % 2 === 1 ? width : width + 1));
  return full.slice((full.length - 1) / 2);
}

export function gaussBlurKernel(sigma: number): number[] {
  const k: number[] = [];
  let total = 0;
  for (let i = 0; i <= Math.ceil(3 * sigma); i++) {
    const v = Math.exp((-i * i) / (2 * sigma * sigma));
    k.push(v);
    total += i === 0 ? v : 2 * v;
  }
  return k.map((v) => v / total);
}

/** 縮小 blur の倍率と、縮小側で掛ける sigma（縮小・拡大そのもののぼけを差し引く）。 */
export function downscaledBlur(sigma: number): { factor: number; sigma: number } {
  let factor = 2;
  while (sigma / factor > MAX_FULL_RES_SIGMA) factor *= 2;
  const ownVariance = (factor * factor - 1) / 12 + (factor * factor) / 6;
  return { factor, sigma: Math.sqrt(sigma * sigma - ownVariance) / factor };
}

/**
 * 片側の kernel を (中心からの距離, 重み) の列へ。先頭は中心、以降は隣り合う 2 画素を線形補間 1 回で読む組
 * （MV の fast-box-blur.wgsl と同じ手法。読み出しが半分になる）。
 */
export function linearTaps(kernel: readonly number[]): Float32Array {
  const taps = [0, kernel[0]!];
  for (let i = 1; i < kernel.length; i += 2) {
    const near = kernel[i]!;
    const far = kernel[i + 1] ?? 0;
    taps.push(i + far / (near + far), near + far);
  }
  return new Float32Array(taps);
}

/** SVG の table 転送関数を 256 段の RGBA LUT へ。 */
export function gradientLut(table: { r: string; g: string; b: string }): Uint8Array {
  const channels = [table.r, table.g, table.b].map((s) => s.split(" ").map(Number));
  const out = new Uint8Array(256 * 4);
  channels.forEach((values, c) => {
    const n = values.length - 1;
    for (let i = 0; i < 256; i++) {
      const t = (i / 255) * n;
      const lo = Math.floor(t);
      const a = values[lo]!;
      const b = values[Math.min(lo + 1, n)]!;
      out[i * 4 + c] = Math.max(0, Math.min(255, Math.floor(255 * (a + (t - lo) * (b - a)))));
    }
  });
  for (let i = 0; i < 256; i++) out[i * 4 + 3] = 255;
  return out;
}

interface Program { program: WebGLProgram; loc: (name: string) => WebGLUniformLocation | null }
interface Surface { tex: WebGLTexture; w: number; h: number }
interface Target extends Surface { fbo: WebGLFramebuffer; busy: boolean }
type SetUniforms = (loc: Program["loc"]) => void;

/** keyframe で値が動くと毎フレーム新しい LUT ができるため、溜めすぎない。 */
const MAX_LUTS = 64;

/** accumulator texture → framebuffer へ GPU filter op 列を掛ける。context ごとに 1 つ。 */
export class GpuFilterRunner {
  private readonly programs = new Map<FilterPassName, Program>();
  private readonly luts = new Map<string, WebGLTexture>();
  private targets: Target[] = [];
  private mapTex: WebGLTexture | null = null;
  private readonly vao: WebGLVertexArrayObject;
  /** 入力 texture 自身の補間設定によらず線形で読むため。texelFetch には影響しない。 */
  private readonly linear: WebGLSampler;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly link: (vertex: string, fragment: string) => WebGLProgram,
  ) {
    const vao = gl.createVertexArray();
    if (!vao) throw new Error("createVertexArray failed");
    this.vao = vao;
    const sampler = gl.createSampler();
    if (!sampler) throw new Error("createSampler failed");
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.linear = sampler;
  }

  /** `ops` は 1 個以上。`output` は `source` と同じ寸法で、`source` を attach していないこと。 */
  run(ops: readonly GpuFilterOp[], source: Surface, output: WebGLFramebuffer): void {
    const { gl } = this;
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    gl.bindSampler(0, this.linear);
    try {
      let current = source;
      ops.forEach((op, i) => { current = this.apply(op, current, i === ops.length - 1 ? output : null); });
    } finally {
      gl.bindVertexArray(null);
      gl.bindSampler(0, null);
      gl.activeTexture(gl.TEXTURE0);
      for (const t of this.targets) t.busy = false;
    }
  }

  dispose(): void {
    const { gl } = this;
    for (const p of this.programs.values()) gl.deleteProgram(p.program);
    this.clearLuts();
    for (const t of this.targets) this.deleteTarget(t);
    this.targets = [];
    gl.deleteTexture(this.mapTex);
    gl.deleteVertexArray(this.vao);
    gl.deleteSampler(this.linear);
  }

  /** 書き出し終了時: 全画面の中間 texture を手放す（program は残す）。 */
  releaseTargets(): void {
    for (const t of this.targets) this.deleteTarget(t);
    this.targets = [];
    this.clearLuts();
  }

  private apply(op: GpuFilterOp, src: Surface, out: WebGLFramebuffer | null): Surface {
    const { gl } = this;
    switch (op.kind) {
      case "blur":
        return this.blur(op.sigma, src, out);
      case "chroma": {
        // Chrome の feOffset は整数 px に丸める（floor(v + 0.5)）。
        const px = (v: number): number => (op.subpixel ? v : Math.floor(v + 0.5));
        return this.pass("chroma", src, out, (loc) => {
          gl.uniform2f(loc("uShift"), px(op.dx), px(op.dy));
          gl.uniform2f(loc("uShiftB"), px(-op.dx), px(-op.dy));
          gl.uniform1i(loc("uScreen"), op.screen ? 1 : 0);
          gl.uniform1i(loc("uSubpixel"), op.subpixel ? 1 : 0);
        });
      }
      case "gradient": {
        const lut = this.lut(`g${op.table.r}|${op.table.g}|${op.table.b}`, () => {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, gradientLut(op.table));
        });
        return this.pass("gradient", src, out, (loc) => gl.uniform1f(loc("uAmount"), op.amount), lut);
      }
      case "mosaic":
        return this.pass("mosaic", src, out, (loc) => {
          gl.uniform1f(loc("uBlock"), op.block);
          gl.uniform1f(loc("uTile"), Math.min(MOSAIC_TILE_MAX_DIM, Math.max(MOSAIC_TILE_MIN_DIM, op.block)));
        });
      case "average": {
        const uniforms: SetUniforms = (loc) => gl.uniform1f(loc("uBlock"), op.block);
        const small = this.pass(op.straightExact ? "averageStraight" : "average", src, null, uniforms, null, Math.ceil(src.w / op.block), Math.ceil(src.h / op.block));
        return this.pass("blocks", small, out, uniforms, null, src.w, src.h);
      }
      case "pass":
        return this.pass(op.pass, src, out, (loc) => {
          gl.uniform1f(loc("uK"), op.scale);
          for (const [name, v] of Object.entries(op.floats)) {
            if (v.length === 1) gl.uniform1fv(loc(name), v);
            else if (v.length === 2) gl.uniform2fv(loc(name), v);
            else gl.uniform3fv(loc(name), v);
          }
          for (const [name, v] of Object.entries(op.ints ?? {})) {
            if (v.length === 1) gl.uniform1iv(loc(name), v);
            else gl.uniform2iv(loc(name), v);
          }
        }, op.lut ? this.tableLut(op.lut) : null);
      case "glow": {
        const bright = this.pass("bright", src, null, (loc) => {
          gl.uniform1f(loc("uSlope"), op.slope);
          gl.uniform1f(loc("uIntercept"), op.intercept);
        });
        const own = this.targets.find((t) => t.tex === src.tex);
        if (own) own.busy = true; // 最後にもう一度読むので、ぼかしの作業用に渡さない
        const blurred = this.blur(op.sigma, bright, null);
        const result = this.pass("glow", src, out, (loc) => {
          gl.uniform3f(loc("uGain"), op.intensity, op.intensity, op.intensity);
          gl.uniform3f(loc("uTint"), op.tint.r, op.tint.g, op.tint.b);
        }, blurred.tex);
        const used = this.targets.find((t) => t.tex === blurred.tex);
        if (used) used.busy = false;
        return result;
      }
      case "displace":
        return this.pass("displace", src, out, (loc) => {
          gl.uniform1f(loc("uScale"), op.map.scale);
          gl.uniform1i(loc("uCodeX"), op.codeAxis === "x" ? 1 : 0);
          gl.uniform1i(loc("uMoveX"), op.moveAxis === "x" ? 1 : 0);
          gl.uniform1f(loc("uShift"), op.shift);
          gl.uniform1f(loc("uK"), op.scale);
        }, this.displaceMap(op.map.codes));
    }
  }

  private tableLut({ key, w, h, data }: FilterLut): WebGLTexture {
    const { gl } = this;
    return this.lut(key, () => {
      const values = data();
      if (values instanceof Float32Array) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, w, h, 0, gl.RG, gl.FLOAT, values);
        return;
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, values);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    });
  }

  private displaceMap(codes: Uint8Array): WebGLTexture {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE1);
    if (this.mapTex) gl.bindTexture(gl.TEXTURE_2D, this.mapTex);
    else this.mapTex = this.texture();
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, codes.length, 1, 0, gl.RED, gl.UNSIGNED_BYTE, codes);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    return this.mapTex;
  }

  private blur(sigma: number, src: Surface, out: WebGLFramebuffer | null): Surface {
    const { gl } = this;
    if (sigma <= MAX_FULL_RES_SIGMA) {
      const kernel = sigma < BOX_MIN_SIGMA ? gaussBlurKernel(sigma) : boxBlurKernel(sigma);
      return this.separable(kernel, src, out);
    }
    const small = downscaledBlur(sigma);
    const kernel = boxBlurKernel(small.sigma);
    const pad = kernel.length;
    const uniforms: SetUniforms = (loc) => {
      gl.uniform1i(loc("uFactor"), small.factor);
      gl.uniform1i(loc("uPad"), pad);
    };
    const size = (v: number): number => Math.ceil(v / small.factor) + 2 * pad;
    const down = this.pass("down", src, null, uniforms, null, size(src.w), size(src.h));
    return this.pass("up", this.separable(kernel, down, null), out, uniforms, null, src.w, src.h);
  }

  private separable(kernel: number[], src: Surface, out: WebGLFramebuffer | null): Surface {
    const { gl } = this;
    const taps = Math.floor(kernel.length / 2) + 1;
    const lut = this.tableLut({ key: `k${kernel.length}|${kernel[0]}`, w: taps, h: 1, data: () => linearTaps(kernel) });
    const axis = (x: number, y: number): SetUniforms => (loc) => {
      gl.uniform1i(loc("uTaps"), taps);
      gl.uniform2f(loc("uAxis"), x, y);
    };
    return this.pass("blur", this.pass("blur", src, null, axis(1, 0), lut), out, axis(0, 1), lut);
  }

  private pass(
    name: FilterPassName,
    src: Surface,
    out: WebGLFramebuffer | null,
    setUniforms: SetUniforms,
    lut: WebGLTexture | null = null,
    w = src.w,
    h = src.h,
  ): Surface {
    const { gl } = this;
    const target = out ? null : this.acquireTarget(w, h);
    const { program, loc } = this.program(name);
    gl.useProgram(program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    gl.uniform1i(loc("uSrc"), 0);
    if (lut) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, lut);
      gl.uniform1i(loc("uLut"), 1);
    }
    gl.uniform2i(loc("uSize"), src.w, src.h);
    gl.uniform1f(loc("uOutH"), h);
    setUniforms(loc);
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ?? target!.fbo);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const used = this.targets.find((t) => t.tex === src.tex);
    if (used) used.busy = false;
    return target ?? { tex: src.tex, w, h };
  }

  private program(name: FilterPassName): Program {
    const existing = this.programs.get(name);
    if (existing) return existing;
    const program = this.link(FILTER_VERTEX, FILTER_FRAGMENTS[name]);
    const cache = new Map<string, WebGLUniformLocation | null>();
    const loc = (uniform: string): WebGLUniformLocation | null => {
      if (!cache.has(uniform)) cache.set(uniform, this.gl.getUniformLocation(program, uniform));
      return cache.get(uniform) ?? null;
    };
    const created = { program, loc };
    this.programs.set(name, created);
    return created;
  }

  private texture(): WebGLTexture {
    const { gl } = this;
    const tex = gl.createTexture();
    if (!tex) throw new Error("createTexture failed");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private lut(key: string, upload: () => void): WebGLTexture {
    const existing = this.luts.get(key);
    if (existing) return existing;
    if (this.luts.size >= MAX_LUTS) this.clearLuts();
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE1);
    const tex = this.texture();
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    upload();
    // compositor は FLIP_Y=true を前提にする（PREMULTIPLY は転送ごとに設定される）。
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.luts.set(key, tex);
    return tex;
  }

  private clearLuts(): void {
    for (const t of this.luts.values()) this.gl.deleteTexture(t);
    this.luts.clear();
  }

  private acquireTarget(w: number, h: number): Target {
    const free = this.targets.find((t) => !t.busy && t.w === w && t.h === h);
    if (free) {
      free.busy = true;
      return free;
    }
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0);
    const tex = this.texture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error("createFramebuffer failed");
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const target = { tex, fbo, w, h, busy: true };
    this.targets.push(target);
    return target;
  }

  private deleteTarget(t: Target): void {
    this.gl.deleteTexture(t.tex);
    this.gl.deleteFramebuffer(t.fbo);
  }
}
