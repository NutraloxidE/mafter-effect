// §27.4.1 — 調整レイヤーの CSS/SVG filter を WebGL2 pass で掛ける（背面を CPU へ読み戻さない）。
//
// 正解は `applyFilterChainToBuffer`（Chrome が PNG 化した背面に掛ける CSS/SVG filter）。座標の丸めや
// 8bit の変位 map まで Chrome に合わせるため、sampler の補間は使わず texelFetch で明示計算する。
// 中間 texture は premultiplied RGBA8 / bottom-origin（accumulator と同じ）。式の中だけ top-origin で扱う。

import type { RGBA } from "../../core/schema";
import {
  chromaOffsetPx,
  displaceNeutralBiasPx,
  glitchSliceDisplaceCodes,
  gradientMapTable,
  MOSAIC_TILE_MAX_DIM,
  MOSAIC_TILE_MIN_DIM,
  pixelStretchDisplaceCodes,
  type DisplaceCodes,
} from "../effectSvg";
import { thresholdTransfer } from "../builtinEffects";
import type { ResolvedEffect } from "../resolved";

export type GpuFilterOp =
  | { kind: "blur"; sigma: number }
  /** `subpixel` = 整数 px に丸めずにずらす（縮小して描くプレビュー用）。 */
  | { kind: "chroma"; dx: number; dy: number; screen: boolean; subpixel?: boolean }
  | { kind: "gradient"; amount: number; table: { r: string; g: string; b: string } }
  | { kind: "mosaic"; block: number }
  | { kind: "glow"; slope: number; intercept: number; sigma: number; intensity: number; tint: RGBA }
  /** 1 軸だけに依存する変位。`shift` は変位の後に全体をずらす整数 px。`scale` は描画先の縮尺（元の 1px が何 px か）。 */
  | { kind: "displace"; map: DisplaceCodes; codeAxis: "x" | "y"; moveAxis: "x" | "y"; shift: number; scale: number };

/** これを超える mosaicLite は Chrome の縮小 tile の丸めを再現できない（185 で画素の 1.9% がずれる）。 */
const MAX_MOSAIC_BLOCK = 64;
/** これを超える blur は縮小してから掛ける（1 画素あたりの読み出し数を抑える）。 */
const MAX_FULL_RES_SIGMA = 64;
/** Chrome の box 近似は sigma 2 以上。それ未満は gauss。 */
const BOX_MIN_SIGMA = 2;

const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

function color(v: unknown, fallback: number): RGBA {
  const o = typeof v === "object" && v !== null ? (v as Partial<RGBA>) : {};
  return { r: num(o.r, fallback), g: num(o.g, fallback), b: num(o.b, fallback), a: 1 };
}

/**
 * CSS/SVG filter 系 effect 列を GPU op 列へ。1 つでも GPU 版が無ければ null（chain ごと CPU へ）。
 * props の既定値と丸めは各 EffectDef.apply と同じ。
 */
export function gpuFilterOps(effects: readonly ResolvedEffect[]): GpuFilterOp[] | null {
  const ops: GpuFilterOp[] = [];
  for (const { type, props } of effects) {
    if (type === "blur") {
      const sigma = Math.max(0, num(props["blurriness"], 0));
      if (sigma > 0) ops.push({ kind: "blur", sigma });
    } else if (type === "chromaSplit") {
      const { dx, dy } = chromaOffsetPx(Math.max(0, num(props["amount"], 4)), num(props["angle"], 0));
      ops.push({ kind: "chroma", dx, dy, screen: (props["mode"] ?? "rgb") !== "rgb" });
    } else if (type === "gradientMap") {
      const preset = typeof props["preset"] === "string" ? props["preset"] : "thermal";
      ops.push({
        kind: "gradient",
        amount: Math.min(1, Math.max(0, num(props["amount"], 1))),
        table: gradientMapTable(preset, num(props["phase"], 0), color(props["colorA"], 0), color(props["colorB"], 1)),
      });
    } else if (type === "mosaicLite") {
      const block = Math.max(1, Math.round(num(props["blockSize"], 16)));
      if (block > MAX_MOSAIC_BLOCK) return null;
      if (block > 1) ops.push({ kind: "mosaic", block });
    } else {
      return null;
    }
  }
  return ops;
}

const STRETCH_DIRECTIONS = ["right", "left", "down", "up"] as const;

/**
 * プレビュー再生用。書き出しで使う `gpuFilterOps` より多くの effect を受け付ける。`w`/`h` は filter region の寸法。
 * 書き出しの正解は Chrome の画素なので、画素まで合うことを確かめていない effect はこちらだけに置く。
 */
export function gpuPreviewFilterOps(effects: readonly ResolvedEffect[], w: number, h: number): GpuFilterOp[] | null {
  const ops: GpuFilterOp[] = [];
  for (const effect of effects) {
    if (!effect.enabled) continue;
    const { type, props } = effect;
    if (type === "mosaicLite") {
      const block = Math.max(1, Math.round(num(props["blockSize"], 16)));
      if (block > 1) ops.push({ kind: "mosaic", block });
    } else if (type === "hyperGlow") {
      const radius = Math.max(0, num(props["radius"], 24));
      const intensity = Math.max(0, num(props["intensity"], 1.5));
      if (radius === 0 || intensity === 0) continue;
      ops.push({
        kind: "glow",
        ...thresholdTransfer(Math.min(1, Math.max(0, num(props["threshold"], 0.7)))),
        sigma: radius * Math.min(1, Math.max(0.1, num(props["quality"], 1))),
        intensity,
        tint: color(props["tint"], 1),
      });
    } else if (type === "glitchSlice") {
      const density = Math.min(1, Math.max(0, num(props["intensity"], 0.5)));
      const maxShift = Math.max(0, num(props["maxShift"], 60));
      if (density === 0 || maxShift === 0) continue;
      const map = glitchSliceDisplaceCodes({
        w, h, density, maxShift,
        sliceHeight: num(props["sliceHeight"], 24),
        seed: num(props["seed"], 0),
        evolution: num(props["evolution"], 0),
      });
      ops.push({ kind: "displace", map, codeAxis: "y", moveAxis: "x", shift: 0, scale: 1 });
    } else if (type === "pixelStretch") {
      const length = Math.max(0, num(props["length"], 300));
      if (length === 0) continue;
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
      stages.forEach((map, i) => ops.push({
        kind: "displace", map, codeAxis: axis, moveAxis: axis, shift: i === stages.length - 1 ? shift : 0, scale: 1,
      }));
    } else {
      const exact = gpuFilterOps([effect]);
      if (!exact) return null;
      ops.push(...exact);
    }
  }
  return ops;
}

/** 縮小した描画先に掛けるため、px 単位の量を `k` 倍にする。 */
export function scaleFilterOps(ops: readonly GpuFilterOp[], k: number): GpuFilterOp[] {
  if (k === 1) return [...ops];
  return ops.map((op): GpuFilterOp => {
    switch (op.kind) {
      case "blur":
      case "glow": return { ...op, sigma: op.sigma * k };
      case "chroma": return { ...op, dx: op.dx * k, dy: op.dy * k, subpixel: true };
      case "mosaic": return { ...op, block: Math.max(1, op.block * k) };
      case "displace": return { ...op, scale: k };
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
  while (sigma / factor > 32) factor *= 2;
  const ownVariance = (factor * factor - 1) / 12 + (factor * factor) / 6;
  return { factor, sigma: Math.sqrt(sigma * sigma - ownVariance) / factor };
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

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// uOutH = 出力の高さ。at() の範囲外は透明（Chrome の filter と同じ decal）。
const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform sampler2D uLut;
uniform ivec2 uSize;
uniform float uOutH;
out vec4 o;
vec2 pos() { return vec2(gl_FragCoord.x, uOutH - gl_FragCoord.y); }
vec4 at(ivec2 p) {
  if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, uSize))) return vec4(0.0);
  return texelFetch(uSrc, ivec2(p.x, uSize.y - 1 - p.y), 0);
}
`;

const SMOOTH_AT = `
vec4 smoothAt(vec2 p) {
  ivec2 i = ivec2(floor(p));
  vec2 f = p - vec2(i);
  if (f == vec2(0.0)) return at(i);
  return mix(mix(at(i), at(i + ivec2(1, 0)), f.x), mix(at(i + ivec2(0, 1)), at(i + ivec2(1, 1)), f.x), f.y);
}`;

const FRAGMENTS = {
  chroma: `${HEAD}
uniform vec2 uShiftB;
uniform bool uSubpixel;
uniform vec2 uShift;
uniform bool uScreen;
vec4 shifted(vec2 by) {
  vec2 p = pos() - by;
  if (!uSubpixel) return at(ivec2(floor(p)));
  if (any(lessThan(p, vec2(0.0))) || any(greaterThanEqual(p, vec2(uSize)))) return vec4(0.0);
  return texture(uSrc, vec2(p.x, float(uSize.y) - p.y) / vec2(uSize));
}
void main() {
  vec4 s = at(ivec2(pos())), r = shifted(uShift), b = shifted(uShiftB);
  float a = 1.0 - (1.0 - r.a) * (1.0 - s.a) * (1.0 - b.a);
  vec3 c = uScreen ? vec3(r.r + s.r - r.r * s.r, s.g, b.b + s.b - b.b * s.b) : vec3(r.r, s.g, b.b);
  o = vec4(c, a) * s.a;
}`,
  gradient: `${HEAD}
uniform float uAmount;
void main() {
  vec4 s = at(ivec2(pos()));
  if (s.a == 0.0) { o = vec4(0.0); return; }
  float luma = floor(dot(s.rgb / s.a, vec3(0.213, 0.715, 0.072)) * 255.0 + 0.5);
  vec3 mapped = texelFetch(uLut, ivec2(int(luma), 0), 0).rgb * s.a;
  o = vec4(mapped * uAmount + s.rgb * (1.0 - uAmount), s.a);
}`,
  // mosaicGridSnapFilter の 8bit 変位 tile（補間と丸めを含む）を式で再現する。
  mosaic: `${HEAD}
uniform float uBlock;
uniform float uTile;
float channel(float t) {
  float hi = (1.0 - 0.5 / uBlock) * 255.0, lo = (0.5 / uBlock) * 255.0;
  t = clamp(t, 0.0, uTile - 1.0);
  float i = floor(t);
  float a = floor(hi + (lo - hi) * (i / uTile) + 0.5);
  float b = floor(hi + (lo - hi) * (min(i + 1.0, uTile - 1.0) / uTile) + 0.5);
  return floor(mix(a, b, t - i) + 0.5) / 255.0;
}
void main() {
  vec2 c = pos();
  vec2 k = (mod(c - 0.5, uBlock) + 0.5) * uTile / uBlock - 0.5;
  o = at(ivec2(floor(c + uBlock * (vec2(channel(k.x), channel(k.y)) - 0.5))));
}`,
  blur: `${HEAD}
uniform int uRadius;
uniform ivec2 uAxis;
void main() {
  ivec2 p = ivec2(pos());
  vec4 sum = vec4(0.0);
  for (int i = -uRadius; i <= uRadius; i++) sum += at(p + uAxis * i) * texelFetch(uLut, ivec2(abs(i), 0), 0).r;
  o = sum;
}`,
  bright: `${HEAD}
uniform float uSlope;
uniform float uIntercept;
void main() {
  vec4 s = at(ivec2(pos()));
  if (s.a == 0.0) { o = vec4(0.0); return; }
  o = vec4(clamp(s.rgb / s.a * uSlope + uIntercept, 0.0, 1.0) * s.a, s.a);
}`,
  // uLut = ぼかした明部（uSrc と同じ寸法）。
  glow: `${HEAD}
uniform vec3 uGain;
uniform vec3 uTint;
void main() {
  ivec2 p = ivec2(pos());
  vec4 s = at(p);
  vec4 g = texelFetch(uLut, ivec2(p.x, uSize.y - 1 - p.y), 0);
  g.rgb = min(g.rgb * uGain, vec3(g.a)) * uTint;
  o = s + g - s * g;
}`,
  displace: `${HEAD}
uniform float uScale;
uniform float uK;
uniform bool uCodeX;
uniform bool uMoveX;
uniform float uShift;
void main() {
  vec2 p = pos() - uShift * uK;
  if (any(lessThan(p, vec2(0.0))) || any(greaterThanEqual(p, vec2(uSize)))) { o = vec4(0.0); return; }
  int code = min(int((uCodeX ? p.x : p.y) / uK), textureSize(uLut, 0).x - 1);
  float moved = uScale * (texelFetch(uLut, ivec2(code, 0), 0).r - 0.5);
  float neutral = uScale * (128.0 / 255.0 - 0.5);
  vec2 d = uMoveX ? vec2(moved, neutral) : vec2(neutral, moved);
  o = at(ivec2(floor(p + d * uK)));
}`,
  // uPad = 縮小側の余白（画面外へにじむ分）。
  down: `${HEAD}
uniform int uFactor;
uniform int uPad;
void main() {
  ivec2 base = (ivec2(pos()) - uPad) * uFactor;
  vec4 sum = vec4(0.0);
  for (int y = 0; y < uFactor; y++) for (int x = 0; x < uFactor; x++) sum += at(base + ivec2(x, y));
  o = sum / float(uFactor * uFactor);
}`,
  up: `${HEAD}${SMOOTH_AT}
uniform int uFactor;
uniform int uPad;
void main() {
  o = smoothAt(pos() / float(uFactor) + float(uPad) - 0.5);
}`,
} as const;

type PassName = keyof typeof FRAGMENTS;
interface Program { program: WebGLProgram; loc: (name: string) => WebGLUniformLocation | null }
interface Surface { tex: WebGLTexture; w: number; h: number }
interface Target extends Surface { fbo: WebGLFramebuffer; busy: boolean }
type SetUniforms = (loc: Program["loc"]) => void;

/** keyframe で値が動くと毎フレーム新しい LUT ができるため、溜めすぎない。 */
const MAX_LUTS = 64;

/** accumulator texture → framebuffer へ GPU filter op 列を掛ける。context ごとに 1 つ。 */
export class GpuFilterRunner {
  private readonly programs = new Map<PassName, Program>();
  private readonly luts = new Map<string, WebGLTexture>();
  private targets: Target[] = [];
  private mapTex: WebGLTexture | null = null;
  private readonly vao: WebGLVertexArrayObject;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly link: (vertex: string, fragment: string) => WebGLProgram,
    /** これを超える blur は縮小してから掛ける。小さいほど速く、その分だけ粗い。 */
    private readonly maxFullResSigma = MAX_FULL_RES_SIGMA,
  ) {
    const vao = gl.createVertexArray();
    if (!vao) throw new Error("createVertexArray failed");
    this.vao = vao;
  }

  /** `ops` は 1 個以上。`output` は `source` と同じ寸法で、`source` を attach していないこと。 */
  run(ops: readonly GpuFilterOp[], source: Surface, output: WebGLFramebuffer): void {
    const { gl } = this;
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    try {
      let current = source;
      ops.forEach((op, i) => { current = this.apply(op, current, i === ops.length - 1 ? output : null); });
    } finally {
      gl.bindVertexArray(null);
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
    if (sigma <= this.maxFullResSigma) {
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
    const lut = this.lut(`k${kernel.length}|${kernel[0]}`, () => {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, kernel.length, 1, 0, gl.RED, gl.FLOAT, new Float32Array(kernel));
    });
    const axis = (x: number, y: number): SetUniforms => (loc) => {
      gl.uniform1i(loc("uRadius"), kernel.length - 1);
      gl.uniform2i(loc("uAxis"), x, y);
    };
    return this.pass("blur", this.pass("blur", src, null, axis(1, 0), lut), out, axis(0, 1), lut);
  }

  private pass(
    name: PassName,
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

  private program(name: PassName): Program {
    const existing = this.programs.get(name);
    if (existing) return existing;
    const program = this.link(VERTEX, FRAGMENTS[name]);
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
    // texelFetch には影響しない。整数 px に丸めない chroma だけが使う。
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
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
