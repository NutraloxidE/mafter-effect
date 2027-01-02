// #78 Phase 2 — WebGPU 合成 backend（WebGl2Compositor と同じ責務・同じ合成式）。
//
// スコープ（WebGl2Compositor の現機能の置き換えに限る。追加 effect は Phase 3）:
//   - normal + 15 CSS mix-blend-mode の z 順累積（W3C Compositing & Blending の式を WGSL で明示計算）
//   - adjustment は GPU 可能 chain（対応 filter と mosaic）だけ。それ以外は throw → 呼び出し側が fallback
//   - matte / transform / perspective は capture 段で焼込済み（責務外・resolve/DOM 側の責務は不変）
//   - nested（compositeContainer）は Canvas2D のまま
//
// 規約（WebGl2Compositor の blend パスと同一）:
//   - レイヤ source は **straight** RGBA8 で upload、accumulator は **premultiplied** RGBA8 の ping-pong。
//   - sRGB 空間のまま（linear 化しない）。Canvas2D globalCompositeOperation と許容差内で一致させる。
//   - 座標: WebGPU は texture・framebuffer とも top-left 原点。全 pass を textureLoad(@builtin(position))
//     で 1:1 に読むので Y 反転も sampler も要らない（GL 版の UNPACK_FLIP_Y / bottom-origin 補正は不要）。
//
// 非同期の閉じ込め（RasterCompositor の同期契約を壊さない）:
//   - adapter / device / pipeline 生成は `ensureWebGpuCompositor()`（async）で 1 回だけ。合成は同期 API。
//   - 検証エラーは `settle()`（async）で popErrorScope して確認してから `finish()` で提示する。
//     合成結果は持続する accumulator texture にあるので、settle を await しても失われない。
//   - 映像書き出し（`runWithDeferredWebGpu`）の canvas 出力だけは確認を後回しにして先行し、エラーが
//     あれば書き出し全体をやり直す。
//   - 出力方式は 2 つ（初期化時の実機 probe で選ぶ・`__mafterWebGpuOutput` で強制可）:
//     * "canvas": accumulator を WebGPU canvas に提示。current texture は次の rendering update で失効
//       しうる（WebGL の preserveDrawingBuffer 相当は無い）ので、`finish()` は提示と 2D canvas への複製
//       （または VideoFrame 化される canvas の返却）を**同一 task 内**で行う。directSurface で返した
//       canvas は呼び出し側が同じ task 内（await の続きのマイクロタスク）で消費すること。
//     * "readback": accumulator を straight へ変換して buffer に読み戻し、`settle()` 内で 2D canvas を
//       作る。canvas 提示の lifetime に依存しない。SwiftShader（Chromium 158）では WebGPU canvas の
//       読み出しで device が破棄されるため、そこではこちらになる（2026-12-12 実測）。
//   - GPU 命令は 1 フレームでまとめて submit する。copyExternalImageToTexture / drawElementImageToTexture /
//     writeBuffer は queue 操作なので、レイヤごとに別の source texture・uniform を使い（上限 POOL_SIZE で
//     途中 submit して再利用）、順序を保ったまま submit 回数をレイヤ数に比例させない。

import { gpuFilterOps } from "./gpuFilters";
import { ADJUSTMENT_FILTER_WGSL, ADJUSTMENT_UNIFORM_BYTES, webGpuAdjustmentPasses, webGpuComplexAdjustmentPlan } from "./webGpuAdjustmentFilters";
import { calibratePixelSortAlphaLut, calibrateMeasuredPixelSortAlphaLut } from "./pixelSortAlphaLut";
import { pixelSortCapacity, pixelSortShader, pixelSortUniform } from "./webGpuPixelSorter";
import { parsePixelSortParams } from "../pixelSortParams";
import { isPixelSortIdentity } from "../pixelSort";
import { gpuAdjustmentCapability, isWebGpuMixedSorterEnabled } from "./gpuChainCapability";
import type { BlendMode, TrackMatteMode } from "../../core/schema";
import { isLumaTrackMatte, isInvertedTrackMatte } from "../../core/trackMatte";
import type { ExportChain } from "../exportComposite";
import type { NativeElementSource } from "../nativeElementCapture";
import type { RasterCompositor } from "./RasterCompositor";
import { blendModeToGpuId } from "./WebGL2Compositor";
import { RetainedSourceCache, recordSourceUse } from "./retainedSourceCache";
import { GPU_QUAD_UNIFORM_FLOATS, QUAD_WGSL, recordGpuQuadDraw, type GpuQuad } from "./gpuQuad";

const FULLSCREEN_VS = /* wgsl */ `
@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  // 1 枚の大三角形で画面全体を覆う。
  let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}
`;

// WebGl2Compositor.BLEND_FRAGMENT_SRC の WGSL 移植（式・mode id は同一）。
const BLEND_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
struct Params { mode: i32, _p0: i32, _p1: i32, _p2: i32 };
@group(0) @binding(0) var backdrop: texture_2d<f32>; // premultiplied accumulator
@group(0) @binding(1) var srcTex: texture_2d<f32>;   // straight source layer
@group(0) @binding(2) var<uniform> params: Params;

fn unpremult(c: vec4f) -> vec3f { return select(vec3f(0.0), c.rgb / c.a, c.a > 0.0); }
fn b_screen(cb: f32, cs: f32) -> f32 { return cb + cs - cb * cs; }
fn b_hardlight(cb: f32, cs: f32) -> f32 {
  if (cs <= 0.5) { return cb * (2.0 * cs); }
  return b_screen(cb, 2.0 * cs - 1.0);
}
fn b_softlight(cb: f32, cs: f32) -> f32 {
  var d: f32;
  if (cb <= 0.25) { d = ((16.0 * cb - 12.0) * cb + 4.0) * cb; } else { d = sqrt(cb); }
  if (cs <= 0.5) { return cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb); }
  return cb + (2.0 * cs - 1.0) * (d - cb);
}
fn b_colordodge(cb: f32, cs: f32) -> f32 {
  if (cb == 0.0) { return 0.0; }
  if (cs >= 1.0) { return 1.0; }
  return min(1.0, cb / (1.0 - cs));
}
fn b_colorburn(cb: f32, cs: f32) -> f32 {
  if (cb >= 1.0) { return 1.0; }
  if (cs == 0.0) { return 0.0; }
  return 1.0 - min(1.0, (1.0 - cb) / cs);
}
fn sepChannel(mode: i32, cb: f32, cs: f32) -> f32 {
  switch (mode) {
    case 1: { return cb * cs; }
    case 2: { return b_screen(cb, cs); }
    case 3: { return b_hardlight(cs, cb); }
    case 4: { return min(cb, cs); }
    case 5: { return max(cb, cs); }
    case 6: { return b_colordodge(cb, cs); }
    case 7: { return b_colorburn(cb, cs); }
    case 8: { return b_hardlight(cb, cs); }
    case 9: { return b_softlight(cb, cs); }
    case 10: { return abs(cb - cs); }
    case 11: { return cb + cs - 2.0 * cb * cs; }
    default: { return cs; }
  }
}
fn lum(c: vec3f) -> f32 { return 0.3 * c.r + 0.59 * c.g + 0.11 * c.b; }
fn clipColor(cIn: vec3f) -> vec3f {
  var c = cIn;
  let l = lum(c);
  let n = min(min(c.r, c.g), c.b);
  let x = max(max(c.r, c.g), c.b);
  // 分母 0（全チャネル同値で l が範囲外に丸め出た場合）は 0/0=NaN になり、source alpha=0 の画素でも
  // 0*NaN で backdrop を黒く潰す（#78 実測: 白に近い backdrop 上の非分離 blend）。その時は灰色 l のまま。
  if (n < 0.0 && l - n > 0.0) { c = l + (c - l) * l / (l - n); }
  if (x > 1.0 && x - l > 0.0) { c = l + (c - l) * (1.0 - l) / (x - l); }
  return c;
}
fn setLum(c: vec3f, l: f32) -> vec3f { return clipColor(c + (l - lum(c))); }
fn sat(c: vec3f) -> f32 { return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }
fn setSat(c: vec3f, s: f32) -> vec3f {
  let mn = min(min(c.r, c.g), c.b);
  let mx = max(max(c.r, c.g), c.b);
  let d = mx - mn;
  return select(vec3f(0.0), (c - mn) * s / d, d > 0.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = vec2i(pos.xy);
  let bpm = textureLoad(backdrop, p, 0);
  let ab = bpm.a;
  let cb = unpremult(bpm);
  let s = textureLoad(srcTex, p, 0);
  let as_ = s.a;
  let cs = s.rgb;
  let mode = params.mode;
  var B: vec3f;
  if (mode >= 100) {
    if (mode == 100) { B = setLum(setSat(cs, sat(cb)), lum(cb)); }
    else if (mode == 101) { B = setLum(setSat(cb, sat(cs)), lum(cb)); }
    else if (mode == 102) { B = setLum(cs, lum(cb)); }
    else { B = setLum(cb, lum(cs)); }
  } else {
    B = vec3f(sepChannel(mode, cb.r, cs.r), sepChannel(mode, cb.g, cs.g), sepChannel(mode, cb.b, cs.b));
  }
  let csb = mix(cs, B, ab);
  let co = as_ * csb + bpm.rgb * (1.0 - as_);
  let ao = as_ + ab * (1.0 - as_);
  return vec4f(co, ao);
}
`;

// mosaic（CPU blockAverage と一致）: pass1 = top-origin ブロックの straight 平均（部分ブロックは範囲内のみ）。
const MOSAIC_DOWN_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
struct Params { w: i32, h: i32, bs: i32, _p: i32 };
@group(0) @binding(0) var accum: texture_2d<f32>;
@group(0) @binding(1) var<uniform> params: Params;
fn unpremult(c: vec4f) -> vec3f { return select(vec3f(0.0), c.rgb / c.a, c.a > 0.0); }
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let bx = i32(pos.x);
  let by = i32(pos.y);
  var acc = vec4f(0.0);
  var cnt = 0.0;
  for (var dy = 0; dy < params.bs; dy++) {
    let py = by * params.bs + dy;
    if (py >= params.h) { break; }
    for (var dx = 0; dx < params.bs; dx++) {
      let px = bx * params.bs + dx;
      if (px >= params.w) { break; }
      let c = textureLoad(accum, vec2i(px, py), 0);
      acc += vec4f(unpremult(c), c.a);
      cnt += 1.0;
    }
  }
  if (cnt <= 0.0) { return vec4f(0.0); }
  return acc / cnt;
}
`;

const MOSAIC_UP_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
struct Params { w: i32, h: i32, bs: i32, _p: i32 };
@group(0) @binding(0) var temp: texture_2d<f32>; // straight per-block avg
@group(0) @binding(1) var<uniform> params: Params;
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let st = textureLoad(temp, vec2i(i32(pos.x) / params.bs, i32(pos.y) / params.bs), 0);
  return vec4f(st.rgb * st.a, st.a);
}
`;

// normal: straight source を premultiplied にし、固定機能の source-over で accumulator へ重ねる。
const NORMAL_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let s = textureLoad(srcTex, vec2i(pos.xy), 0);
  return vec4f(s.rgb * s.a, s.a);
}
`;

const TRACK_MATTE_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
struct P { luma:u32, invert:u32, _pad0:u32, _pad1:u32 };
@group(0) @binding(0) var fill:texture_2d<f32>;
@group(0) @binding(1) var matte:texture_2d<f32>;
@group(0) @binding(2) var<uniform> p:P;
@fragment fn fs(@builtin(position) pos:vec4f)->@location(0) vec4f {
  let f=vec4u(round(textureLoad(fill,vec2i(pos.xy),0)*255.0));
  let m=vec4u(round(textureLoad(matte,vec2i(pos.xy),0)*255.0));
  var a:u32;
  if(p.luma==0u){
    let mask=select(m.a,255u-m.a,p.invert!=0u);
    a=(f.a*mask+127u)/255u;
  }else{
    let mask=f32(2126u*m.r+7152u*m.g+722u*m.b)*f32(m.a)/650250000.0;
    a=u32(floor(f32(f.a)*select(mask,1.0-mask,p.invert!=0u)+0.5));
  }
  let pm=(f.rgb*a+vec3u(127u))/vec3u(255u);
  return vec4f(vec3f(pm),f32(a))/255.0;
}
`;

const PRESENT_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var accum: texture_2d<f32>;
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return textureLoad(accum, vec2i(pos.xy), 0);
}
`;

// readback 用: premultiplied accumulator → straight（putImageData の入力形式）。
const UNPREMULT_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var accum: texture_2d<f32>;
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let c = textureLoad(accum, vec2i(pos.xy), 0);
  return select(vec4f(0.0), vec4f(c.rgb / c.a, c.a), c.a > 0.0);
}
`;

const TEX_FORMAT: GPUTextureFormat = "rgba8unorm";
const SOURCE_OVER: GPUBlendComponent = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" };
/** 1 回の submit にまとめるレイヤ数の上限（= source texture / uniform の pool サイズ）。 */
const POOL_SIZE = 8;
/** 1 回の submit で描ける quad 数（uniform buffer の枠）。 */
const QUAD_POOL_SIZE = 256;

export type WebGpuOutputMode = "canvas" | "readback";

interface FrameTargets {
  w: number;
  h: number;
  accum: [GPUTexture, GPUTexture];
  adjustmentScratch: Map<string, MosaicTemp>;
  /** source texture pool（POOL_SIZE 枚・straight）。 */
  src: GPUTexture[];
  /** blend bind group: [pool index][読む accumulator index]。 */
  blendBind: [GPUBindGroup, GPUBindGroup][];
  /** normal 用 bind group（source だけを読む）: [pool index]。 */
  normalBind: GPUBindGroup[];
  presentBind: [GPUBindGroup, GPUBindGroup];
  /** readback 用（readback mode のみ）。 */
  straight: GPUTexture | null;
  unpremultBind: [GPUBindGroup, GPUBindGroup] | null;
  readBuffer: GPUBuffer | null;
  bytesPerRow: number;
}

interface MosaicTemp {
  w: number;
  h: number;
  tex: GPUTexture;
}

/** フレーム間で保持するレイヤ texture。uniform を自前で持つので pool の枠を使わない。 */
interface RetainedSource {
  tex: GPUTexture;
  params: GPUBuffer;
  normalBind: GPUBindGroup;
  /** 非 normal blend 用（accumulator を参照するので target を作り直したら作り直す）。 */
  blendBind: [GPUBindGroup, GPUBindGroup] | null;
  blendTargets: FrameTargets | null;
}

interface RetainedImage {
  tex: GPUTexture;
  bind: GPUBindGroup;
}

interface QuadPass {
  pipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
  uniforms: GPUBuffer;
  stride: number;
  whiteBind: GPUBindGroup;
}

interface GpuState {
  device: GPUDevice;
  output: WebGpuOutputMode;
  canvas: HTMLCanvasElement | null;
  context: GPUCanvasContext | null;
  blendPipeline: GPURenderPipeline;
  normalPipeline: GPURenderPipeline;
  retained: RetainedSourceCache<RetainedSource>;
  images: RetainedSourceCache<RetainedImage>;
  quad: QuadPass;
  adjustmentPipeline: GPURenderPipeline;
  pixelSortPipeline: Promise<GPUComputePipeline | null> | null;
  pixelSortAlphaPipeline: Promise<GPUComputePipeline | null> | null;
  pixelSortAlphaLut: GPUTexture | null;
  mattePipeline: Promise<GPURenderPipeline | null> | null;
  pixelSortCapacity: number;
  adjustmentParams: GPUBuffer[];
  adjustmentSampler: GPUSampler;
  mosaicDownPipeline: GPURenderPipeline;
  mosaicUpPipeline: GPURenderPipeline;
  presentPipeline: GPURenderPipeline;
  unpremultPipeline: GPURenderPipeline;
  /** uniform pool（POOL_SIZE 個・16 byte）。blend / mosaic 共用。 */
  params: GPUBuffer[];
  targets: FrameTargets | null;
  mosaicTemp: MosaicTemp | null;
  broken: boolean;
  /** device.lost / uncaptured error の理由（計測用）。 */
  lastError: string | null;
}

let state: GpuState | null = null;
let initPromise: Promise<GpuState | null> | null = null;
let inUse = false;

/**
 * 実行時 flag（非直列化・既定 OFF）。`globalThis.__mafterWebGpuCompositor = true` のときだけ、
 * WebGL2 compositor が使われる場面で WebGPU を先に試す。既定化の判断は実 GPU での計測後（#78 Phase 2）。
 */
export function isWebGpuCompositorEnabled(): boolean {
  return (globalThis as { __mafterWebGpuCompositor?: unknown }).__mafterWebGpuCompositor === true;
}

/**
 * 直接 HTML 入力（drawElementImageToTexture）の kill switch（非直列化・切り分け用）。
 * `globalThis.__mafterWebGpuDirectInput = false` で native capture の canvas を upload する経路にする。
 */
export function isWebGpuDirectInputEnabled(): boolean {
  return (globalThis as { __mafterWebGpuDirectInput?: unknown }).__mafterWebGpuDirectInput !== false;
}

/** 出力方式の強制（bench / 切り分け用・非直列化）。未指定なら実機 probe で決める。 */
function forcedOutputMode(): WebGpuOutputMode | null {
  const v = (globalThis as { __mafterWebGpuOutput?: unknown }).__mafterWebGpuOutput;
  return v === "canvas" || v === "readback" ? v : null;
}

export interface WebGpuCompositorStats {
  frames: number;
  directSurfaceFrames: number;
  elementUploads: number;
  canvasUploads: number;
  adjustmentPasses: number;
  pixelSortPasses: number;
  mattePasses: number;
  submits: number;
  readbackFrames: number;
  /** 完了を待たずに次へ進んだフレーム数。 */
  deferredFrames: number;
  /** 現在の出力方式（未初期化なら null）。 */
  output: WebGpuOutputMode | null;
  /** canvas 出力 probe が失敗して readback を選んだ回数。 */
  canvasProbeFailures: number;
  /** 実機の時間内訳（ms 合計・計測用）: source upload の発行 / settle（GPU 完了待ち + 読み戻し）/ 読み戻し分 / finish。 */
  uploadMs: number;
  settleMs: number;
  readbackMs: number;
  finishMs: number;
  failures: Record<string, number>;
}

const stats: WebGpuCompositorStats = {
  frames: 0, directSurfaceFrames: 0, elementUploads: 0, canvasUploads: 0, adjustmentPasses: 0, pixelSortPasses: 0, mattePasses: 0, submits: 0, readbackFrames: 0, deferredFrames: 0,
  output: null, canvasProbeFailures: 0, uploadMs: 0, settleMs: 0, readbackMs: 0, finishMs: 0, failures: {},
};

function publishStats(): void {
  (globalThis as { __mafterWebGpuCompositorStats?: WebGpuCompositorStats }).__mafterWebGpuCompositorStats = stats;
}

/** 失敗理由を記録する（呼び出し側の fallback 判断とは独立の計測）。 */
export function recordWebGpuFailure(reason: string): void {
  stats.failures[reason] = (stats.failures[reason] ?? 0) + 1;
  publishStats();
}

export function getWebGpuCompositorStats(): WebGpuCompositorStats {
  return { ...stats, failures: { ...stats.failures } };
}

export function resetWebGpuCompositorStats(): void {
  stats.frames = 0;
  stats.directSurfaceFrames = 0;
  stats.elementUploads = 0;
  stats.canvasUploads = 0;
  stats.submits = 0;
  stats.adjustmentPasses = 0;
  stats.pixelSortPasses = 0;
  stats.mattePasses = 0;
  stats.readbackFrames = 0;
  stats.deferredFrames = 0;
  stats.uploadMs = 0;
  stats.settleMs = 0;
  stats.readbackMs = 0;
  stats.finishMs = 0;
  stats.failures = {};
  publishStats();
}

async function createQuadPass(device: GPUDevice): Promise<QuadPass> {
  const module = device.createShaderModule({ code: QUAD_WGSL, label: "mafter-quad" });
  const size = GPU_QUAD_UNIFORM_FLOATS * 4;
  const align = device.limits.minUniformBufferOffsetAlignment;
  const stride = Math.ceil(size / align) * align;
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      {
        binding: 1,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: size },
      },
    ],
  });
  const pipeline = await device.createRenderPipelineAsync({
    label: "mafter-quad",
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module, entryPoint: "vs" },
    fragment: {
      module, entryPoint: "fs",
      targets: [{ format: TEX_FORMAT, blend: { color: SOURCE_OVER, alpha: SOURCE_OVER } }],
    },
    primitive: { topology: "triangle-strip" },
  });
  const uniforms = device.createBuffer({
    size: stride * QUAD_POOL_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const white = makeTexture(device, 1, 1, "mafter-white");
  device.queue.writeTexture({ texture: white }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1]);
  return { pipeline, layout, uniforms, stride, whiteBind: quadBind(device, layout, uniforms, white) };
}

function quadBind(device: GPUDevice, layout: GPUBindGroupLayout, uniforms: GPUBuffer, tex: GPUTexture): GPUBindGroup {
  return device.createBindGroup({
    layout,
    entries: [
      { binding: 0, resource: tex.createView() },
      { binding: 1, resource: { buffer: uniforms, size: GPU_QUAD_UNIFORM_FLOATS * 4 } },
    ],
  });
}

async function createDeviceState(output: WebGpuOutputMode): Promise<GpuState | null> {
  const gpu = (globalThis.navigator as Navigator | undefined)?.gpu;
  if (!gpu || typeof document === "undefined") return null;
  const adapter = await gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice({requiredLimits:{maxComputeWorkgroupStorageSize:Math.min(adapter.limits.maxComputeWorkgroupStorageSize,32768)}});
  let canvas: HTMLCanvasElement | null = null;
  let context: GPUCanvasContext | null = null;
  if (output === "canvas") {
    canvas = document.createElement("canvas");
    context = canvas.getContext("webgpu");
    if (!context) {
      device.destroy();
      return null;
    }
    context.configure({ device, format: TEX_FORMAT, alphaMode: "premultiplied", usage: GPUTextureUsage.RENDER_ATTACHMENT });
  }

  const pipeline = (code: string, label: string, sourceOver = false) => {
    const module = device.createShaderModule({ code, label });
    return device.createRenderPipelineAsync({
      label,
      layout: "auto",
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{
        format: TEX_FORMAT,
        ...(sourceOver ? { blend: { color: SOURCE_OVER, alpha: SOURCE_OVER } } : {}),
      }] },
      primitive: { topology: "triangle-list" },
    });
  };
  device.pushErrorScope("validation");
  const [blendPipeline, normalPipeline, mosaicDownPipeline, mosaicUpPipeline, presentPipeline, unpremultPipeline, adjustmentPipeline] = await Promise.all([
    pipeline(BLEND_WGSL, "mafter-blend"),
    pipeline(NORMAL_WGSL, "mafter-normal", true),
    pipeline(MOSAIC_DOWN_WGSL, "mafter-mosaic-down"),
    pipeline(MOSAIC_UP_WGSL, "mafter-mosaic-up"),
    pipeline(PRESENT_WGSL, "mafter-present"),
    pipeline(UNPREMULT_WGSL, "mafter-unpremult"),
    pipeline(FULLSCREEN_VS + ADJUSTMENT_FILTER_WGSL, "mafter-adjustment"),
  ]);
  const sorterCapacity = pixelSortCapacity(device.limits.maxComputeWorkgroupStorageSize);
  const quad = await createQuadPass(device);
  const params = Array.from({ length: POOL_SIZE }, () =>
    device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
  const adjustmentParams = Array.from({ length: POOL_SIZE }, () =>
    device.createBuffer({ size: ADJUSTMENT_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
  const initError = await device.popErrorScope();
  if (initError) {
    recordWebGpuFailure("init-validation");
    device.destroy();
    return null;
  }

  const s: GpuState = {
    device, output, canvas, context,
    blendPipeline, normalPipeline, mosaicDownPipeline, mosaicUpPipeline, presentPipeline, unpremultPipeline, adjustmentPipeline, pixelSortPipeline:null, pixelSortAlphaPipeline:null, pixelSortAlphaLut:null, mattePipeline:null, pixelSortCapacity:sorterCapacity, adjustmentParams, adjustmentSampler:device.createSampler({minFilter:"linear",magFilter:"linear",addressModeU:"clamp-to-edge",addressModeV:"clamp-to-edge"}),
    retained: new RetainedSourceCache<RetainedSource>((r) => { r.tex.destroy(); r.params.destroy(); }),
    images: new RetainedSourceCache<RetainedImage>((r) => r.tex.destroy()),
    quad,
    params,
    targets: null, mosaicTemp: null,
    broken: false, lastError: null,
  };
  void device.lost.then((info) => {
    s.broken = true;
    s.retained.clear();
    s.images.clear();
    s.lastError = `device-lost:${info.reason}`;
    recordWebGpuFailure("device-lost");
  });
  device.addEventListener("uncapturederror", (e) => {
    s.lastError = (e as GPUUncapturedErrorEvent).error.message;
    recordWebGpuFailure("uncaptured-error");
  });
  return s;
}

/**
 * canvas 出力が実際に読めるかを確かめる: 既知色を提示 → 同一 task で 2D へ複製して画素を見る →
 * 少し待って device が生きているか。SwiftShader では画素が 0 のまま device が破棄される。
 */
async function probeCanvasOutput(s: GpuState): Promise<boolean> {
  if (!s.canvas || !s.context) return false;
  try {
    s.canvas.width = 4;
    s.canvas.height = 4;
    const encoder = s.device.createCommandEncoder();
    const rp = encoder.beginRenderPass({
      colorAttachments: [{
        view: s.context.getCurrentTexture().createView(),
        loadOp: "clear",
        clearValue: [1, 0, 0, 1],
        storeOp: "store",
      }],
    });
    rp.end();
    s.device.queue.submit([encoder.finish()]);
    const out = document.createElement("canvas");
    out.width = 4;
    out.height = 4;
    const ctx = out.getContext("2d")!;
    ctx.drawImage(s.canvas, 0, 0);
    const px = ctx.getImageData(1, 1, 1, 1).data;
    await s.device.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 50));
    return !s.broken && px[0]! > 250 && px[1]! < 5 && px[3]! > 250;
  } catch {
    return false;
  }
}

async function createState(): Promise<GpuState | null> {
  const forced = forcedOutputMode();
  if (forced === "readback") return createDeviceState("readback");
  const s = await createDeviceState("canvas");
  if (!s) return null;
  if (forced === "canvas") return s;
  if (await probeCanvasOutput(s)) return s;
  stats.canvasProbeFailures += 1;
  recordWebGpuFailure("canvas-output-probe");
  try { s.device.destroy(); } catch { /* already lost */ }
  return createDeviceState("readback");
}

/**
 * device / pipeline を準備する（1 回だけ・共有）。非対応・失敗・使用中は false。device lost 後は
 * 次回呼び出しで作り直す。
 */
export async function ensureWebGpuCompositor(): Promise<boolean> {
  if (inUse) return false;
  if (state && !state.broken) return true;
  if (state?.broken) disposeState();
  if (!initPromise) {
    initPromise = createState().catch(() => {
      recordWebGpuFailure("init-failed");
      return null;
    });
  }
  const s = await initPromise;
  initPromise = null;
  if (!s) return false;
  state = s;
  stats.output = s.output;
  publishStats();
  return !inUse;
}

function destroyTargets(t: FrameTargets): void {
  t.accum.forEach((x) => x.destroy());
  t.adjustmentScratch.forEach(x=>x.tex.destroy());
  t.src.forEach((x) => x.destroy());
  t.straight?.destroy();
  t.readBuffer?.destroy();
}

function disposeState(): void {
  if (!state) return;
  try {
    state.retained.clear();
    state.images.clear();
    if (state.targets) destroyTargets(state.targets);
    state.mosaicTemp?.tex.destroy();
    state.pixelSortAlphaLut?.destroy();
    state.context?.unconfigure();
    state.device.destroy();
  } catch { /* best-effort */ }
  state = null;
  stats.output = null;
}

/** 書き出し終了時に、保持しているレイヤ texture を解放する（device と pipeline は残す）。 */
export function releaseWebGpuRetainedSources(): void {
  if (inUse) return;
  state?.retained.clear();
  state?.images.clear();
}

/** テスト / 計測用: 共有 device を捨てる（出力方式の再 probe にも使う）。 */
export function __disposeWebGpuCompositor(): void {
  disposeState();
  inUse = false;
}

function makeTexture(device: GPUDevice, w: number, h: number, label: string, extra = 0): GPUTexture {
  return device.createTexture({
    label,
    size: [w, h],
    format: TEX_FORMAT,
    // copyExternalImageToTexture / drawElementImageToTexture の転送先には RENDER_ATTACHMENT も要る。
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | extra,
  });
}

function ensureTargets(s: GpuState, w: number, h: number): FrameTargets {
  if (s.targets && s.targets.w === w && s.targets.h === h) return s.targets;
  if (s.targets) destroyTargets(s.targets);
  const { device } = s;
  const accum: [GPUTexture, GPUTexture] = [
    makeTexture(device, w, h, "mafter-accum-0", GPUTextureUsage.STORAGE_BINDING),
    makeTexture(device, w, h, "mafter-accum-1", GPUTextureUsage.STORAGE_BINDING),
  ];
  const src = Array.from({ length: POOL_SIZE }, (_, i) => makeTexture(device, w, h, `mafter-src-${i}`));
  const blendBind = src.map((srcTex, i) => [0, 1].map((r) => device.createBindGroup({
    layout: s.blendPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: accum[r]!.createView() },
      { binding: 1, resource: srcTex.createView() },
      { binding: 2, resource: { buffer: s.params[i]! } },
    ],
  })) as [GPUBindGroup, GPUBindGroup]);
  const singleBind = (pl: GPURenderPipeline) => [0, 1].map((r) => device.createBindGroup({
    layout: pl.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: accum[r]!.createView() }],
  })) as [GPUBindGroup, GPUBindGroup];
  const readback = s.output === "readback";
  const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
  s.targets = {
    w, h, accum, src, blendBind, adjustmentScratch:new Map(),
    normalBind: src.map((srcTex) => device.createBindGroup({
      layout: s.normalPipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: srcTex.createView() }],
    })),
    presentBind: singleBind(s.presentPipeline),
    straight: readback ? makeTexture(device, w, h, "mafter-straight", GPUTextureUsage.COPY_SRC) : null,
    unpremultBind: readback ? singleBind(s.unpremultPipeline) : null,
    readBuffer: readback
      ? device.createBuffer({ size: bytesPerRow * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      : null,
    bytesPerRow,
  };
  return s.targets;
}

function ensureMosaicTemp(s: GpuState, w: number, h: number): MosaicTemp {
  if (s.mosaicTemp && s.mosaicTemp.w === w && s.mosaicTemp.h === h) return s.mosaicTemp;
  s.mosaicTemp?.tex.destroy();
  s.mosaicTemp = { w, h, tex: makeTexture(s.device, w, h, "mafter-mosaic-temp") };
  return s.mosaicTemp;
}

function pass(
  encoder: GPUCommandEncoder,
  view: GPUTextureView,
  pipeline: GPURenderPipeline,
  bind: GPUBindGroup,
): void {
  const rp = encoder.beginRenderPass({
    colorAttachments: [{ view, loadOp: "clear", clearValue: [0, 0, 0, 0], storeOp: "store" }],
  });
  rp.setPipeline(pipeline);
  rp.setBindGroup(0, bind);
  rp.draw(3);
  rp.end();
}

/** 完了を待たずに進んだフレームで後からエラーが分かったときに投げる。書き出しは最初からやり直す。 */
export class WebGpuDeferredError extends Error {}

interface DeferredRun {
  /** 発行順。各 Promise は reject せず、エラー文（正常なら null）で解決する。 */
  pending: Promise<string | null>[];
  error: string | null;
}

let deferredRun: DeferredRun | null = null;

/** 先行して発行するフレーム数（非直列化・切り分け用）。1 = 毎フレーム完了を待つ従来動作。 */
function framesInFlight(): number {
  const v = (globalThis as { __mafterWebGpuFramesInFlight?: unknown }).__mafterWebGpuFramesInFlight;
  return typeof v === "number" && v >= 1 ? Math.floor(v) : 3;
}

/** 完了を待たずに進んだフレームのエラーが判明していれば投げる（フレームの区切りで呼ぶ）。 */
export function throwIfWebGpuDeferredFailed(): void {
  if (deferredRun?.error) throw new WebGpuDeferredError(deferredRun.error);
}

async function awaitOldestDeferred(run: DeferredRun): Promise<void> {
  const error = await run.pending.shift();
  if (error && !run.error) {
    run.error = error;
    recordWebGpuFailure("deferred");
  }
}

/**
 * 映像書き出し 1 本を、WebGPU の毎フレームの完了待ちなしで実行する。エラーは遅れて分かるため、
 * 1 つでもあれば結果を捨て、毎フレーム確認する従来動作（フレーム単位の fallback つき）でやり直す。
 */
export async function runWithDeferredWebGpu<T>(run: () => Promise<T>): Promise<T> {
  if (!isWebGpuCompositorEnabled() || deferredRun || framesInFlight() <= 1) return run();
  const current: DeferredRun = { pending: [], error: null };
  deferredRun = current;
  try {
    const result = await run();
    while (current.pending.length > 0) await awaitOldestDeferred(current);
    throwIfWebGpuDeferredFailed();
    return result;
  } catch (e) {
    if (!(e instanceof WebGpuDeferredError)) throw e;
  } finally {
    deferredRun = null;
  }
  return run();
}

/** WebGPU compositor が今使えるか（ensureWebGpuCompositor 済み・未使用・device 健全）。 */
export function canUseWebGpuCompositor(): boolean {
  return !inUse && state !== null && !state.broken;
}

/**
 * WebGPU 合成 backend。construct → drawLayer / drawElementLayer / applyAdjustment → `await settle()` →
 * `finish()` の 1 パス。normal は開いたままの render pass に固定機能の source-over で重ね（連続する normal は
 * 1 pass）、背面を読む blend / mosaic の前で pass を閉じる。
 */
export class WebGpuCompositor implements RasterCompositor {
  private readonly s: GpuState;
  private readonly t: FrameTargets;
  private readonly nw: number;
  private readonly nh: number;
  private readIdx = 0;
  private opaque: boolean;
  private sorterInputComparable=true;
  private done = false;
  private settled = false;
  private encoder: GPUCommandEncoder;
  /** 現在の accumulator へ normal を重ねている途中の pass。 */
  private normalPass: GPURenderPassEncoder | null = null;
  private normalPassPipeline: GPURenderPipeline | null = null;
  /** 現在の encoder で使った quad uniform の枠数。 */
  private quadSlot = 0;
  /** 現在の encoder で使った pool スロット数（source texture / uniform）。 */
  private slot = 0;
  private readbackCanvas: HTMLCanvasElement | null = null;

  constructor(nw: number, nh: number, bg: string) {
    if (!state || state.broken) throw new Error("WebGpuCompositor: device not ready");
    if (inUse) throw new Error("WebGpuCompositor: re-entrant use unsupported");
    inUse = true;
    this.s = state;
    this.nw = nw;
    this.nh = nh;
    const { device } = this.s;
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    this.s.retained.beginFrame();
    this.s.images.beginFrame();
    this.t = ensureTargets(this.s, nw, nh);
    const [r, g, b, a] = parseBg(bg);
    this.opaque = a === 1;
    this.encoder = device.createCommandEncoder();
    const rp = this.encoder.beginRenderPass({
      colorAttachments: [{
        view: this.t.accum[0].createView(),
        loadOp: "clear",
        clearValue: [r * a, g * a, b * a, a],
        storeOp: "store",
      }],
    });
    rp.end();
  }

  /** pool が尽きたら記録済みの命令を submit して、次のスロットを返す。 */
  private takeSlot(): number {
    if (this.slot >= POOL_SIZE) this.submit();
    return this.slot++;
  }

  private openNormalPass(pipeline: GPURenderPipeline): GPURenderPassEncoder {
    this.normalPass ??= this.encoder.beginRenderPass({
      colorAttachments: [{ view: this.t.accum[this.readIdx]!.createView(), loadOp: "load", storeOp: "store" }],
    });
    if (this.normalPassPipeline !== pipeline) {
      this.normalPass.setPipeline(pipeline);
      this.normalPassPipeline = pipeline;
    }
    return this.normalPass;
  }

  private endNormalPass(): void {
    this.normalPass?.end();
    this.normalPass = null;
    this.normalPassPipeline = null;
  }

  private submit(): void {
    this.endNormalPass();
    this.s.device.queue.submit([this.encoder.finish()]);
    stats.submits += 1;
    this.encoder = this.s.device.createCommandEncoder();
    this.slot = 0;
    this.quadSlot = 0;
  }

  drawLayer(sub: HTMLCanvasElement, blendMode: BlendMode): void {
    if (sub.width === 0 || sub.height === 0) return;
    this.assertOpen();
    const kept = this.s.retained.acquire(sub, "straight", this.nw * this.nh * 4, () => this.createRetained(sub));
    if (kept) {
      this.blend(kept.normalBind, kept.params, () => this.retainedBlendBind(kept), blendMode);
      return;
    }
    const i = this.takeSlot();
    this.upload(sub, this.t.src[i]!);
    recordSourceUse("uploads");
    this.blendSlot(i, blendMode);
  }

  /**
   * image / solid を素材 + 座標から normal 合成する。素材が大きすぎる・保持の予算を超えるときは
   * 何も描かず false（呼び出し側が canvas で描く）。
   */
  drawQuad(quad: GpuQuad): boolean {
    this.assertOpen();
    const { device, images, quad: pass } = this.s;
    const { image } = quad;
    if (image && Math.max(image.width, image.height) > device.limits.maxTextureDimension2D) return false;
    const bind = image
      ? images.acquire(image.element, image.src, image.width * image.height * 4, () => {
        const tex = makeTexture(device, image.width, image.height, "mafter-image");
        const t0 = performance.now();
        device.queue.copyExternalImageToTexture(
          { source: image.element },
          { texture: tex, premultipliedAlpha: true },
          [image.width, image.height],
        );
        stats.uploadMs += performance.now() - t0;
        return { tex, bind: quadBind(device, pass.layout, pass.uniforms, tex) };
      }, true)?.bind
      : pass.whiteBind;
    if (!bind) return false;
    if (this.quadSlot >= QUAD_POOL_SIZE) this.submit();
    const offset = this.quadSlot++ * pass.stride;
    device.queue.writeBuffer(pass.uniforms, offset, quad.uniforms);
    const rp = this.openNormalPass(pass.pipeline);
    rp.setBindGroup(0, bind, [offset]);
    rp.draw(4);
    recordGpuQuadDraw();
    return true;
  }

  private createRetained(sub: HTMLCanvasElement): RetainedSource {
    const { device } = this.s;
    const tex = makeTexture(device, this.nw, this.nh, "mafter-retained-src");
    this.upload(sub, tex);
    return {
      tex,
      params: device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      normalBind: device.createBindGroup({
        layout: this.s.normalPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: tex.createView() }],
      }),
      blendBind: null,
      blendTargets: null,
    };
  }

  private retainedBlendBind(r: RetainedSource): [GPUBindGroup, GPUBindGroup] {
    if (r.blendBind && r.blendTargets === this.t) return r.blendBind;
    r.blendBind = [0, 1].map((a) => this.s.device.createBindGroup({
      layout: this.s.blendPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.t.accum[a]!.createView() },
        { binding: 1, resource: r.tex.createView() },
        { binding: 2, resource: { buffer: r.params } },
      ],
    })) as [GPUBindGroup, GPUBindGroup];
    r.blendTargets = this.t;
    return r.blendBind;
  }

  private upload(sub: HTMLCanvasElement, texture: GPUTexture): void {
    const t0 = performance.now();
    // straight-alpha で upload（GL 版 blend パスの UNPACK_PREMULTIPLY_ALPHA=false と同じ）。capture canvas は
    // 常に nw×nh（compositeExportFrame の契約）なので source texture 全面が上書きされる。
    this.s.device.queue.copyExternalImageToTexture(
      { source: sub },
      { texture, premultipliedAlpha: false },
      [Math.min(sub.width, this.nw), Math.min(sub.height, this.nh)],
    );
    stats.canvasUploads += 1;
    stats.uploadMs += performance.now() - t0;
  }

  /**
   * HTML-in-Canvas の描画済み drawable 要素を canvas を介さず source texture へ転送して合成する
   * （`GPUQueue.drawElementImageToTexture`）。失敗時は throw（呼び出し側が同じ source を replay）。
   */
  drawElementLayer(source: NativeElementSource, blendMode: BlendMode): void {
    this.assertOpen();
    const i = this.takeSlot();
    const queue = this.s.device.queue as GPUQueue & {
      drawElementImageToTexture(
        source: { source: Element },
        destination: { texture: GPUTexture; size: [number, number]; premultipliedAlpha?: boolean },
      ): void;
    };
    const t0 = performance.now();
    // 既定（premultipliedAlpha 未指定）は straight（実機確認済み）。canvas 経路と同じ規約。
    queue.drawElementImageToTexture(
      { source: source.host },
      { texture: this.t.src[i]!, size: [Math.min(source.width, this.nw), Math.min(source.height, this.nh)] },
    );
    source.markTextureUpload();
    stats.elementUploads += 1;
    stats.uploadMs += performance.now() - t0;
    this.blendSlot(i, blendMode);
  }

  private assertOpen(): void {
    if (this.done || this.settled) throw new Error("WebGpuCompositor: already settled");
    if (this.s.broken) throw new Error("WebGpuCompositor: device lost");
  }

  private blendSlot(i: number, blendMode: BlendMode): void {
    this.blend(this.t.normalBind[i]!, this.s.params[i]!, () => this.t.blendBind[i]!, blendMode);
  }

  private blend(
    normalBind: GPUBindGroup,
    params: GPUBuffer,
    blendBind: () => [GPUBindGroup, GPUBindGroup],
    blendMode: BlendMode,
  ): void {
    if (blendMode === "normal") {
      const rp = this.openNormalPass(this.s.normalPipeline);
      rp.setBindGroup(0, normalBind);
      rp.draw(3);
      return;
    }
    this.endNormalPass();
    this.s.device.queue.writeBuffer(params, 0, new Int32Array([blendModeToGpuId(blendMode), 0, 0, 0]));
    const writeIdx = 1 - this.readIdx;
    pass(this.encoder, this.t.accum[writeIdx]!.createView(), this.s.blendPipeline, blendBind()[this.readIdx]!);
    this.readIdx = writeIdx;
  }

  async applyAdjustment(chain: ExportChain, _nw: number, _nh: number): Promise<void> {
    this.assertOpen();
    const capability=gpuAdjustmentCapability(chain,"webgpu");
    if(!capability.ok) throw new Error("WebGPU adjustment: "+capability.reason);
    this.applyFilters(chain.preFilterEffects, chain.frame);
    for (const entry of chain.rasterChain) {
      if (entry.effect.type === "pixelSorter") { await this.applyPixelSorter(entry.effect.props); continue; }
      if (entry.effect.type !== "mosaic") {
        throw new Error(`WebGpuCompositor: raster effect '${entry.effect.type}' has no GPU pass`);
      }
      this.applyMosaic(Math.max(1, Math.round(numProp(entry.effect.props["blockSize"], 16))));
    }
    this.applyFilters(chain.postFilterEffects, chain.frame);
  }

  private applyFilters(effects: ExportChain["preFilterEffects"], frame: number): void {
    const ops = gpuFilterOps(effects, {w: this.nw, h: this.nh, frame});
    if (!ops) throw new Error("WebGPU adjustment: filter compilation failed");
    const plans=ops.map(op=>{
      const complex=webGpuComplexAdjustmentPlan(op,this.nw,this.nh);
      return complex?{complex,uniforms:null}:{complex:null,uniforms:webGpuAdjustmentPasses(op)};
    });
    if(plans.some(p=>!p.complex&&!p.uniforms))throw new Error("WebGPU adjustment: unsupported filter operation");
    for(const p of plans){
      if(p.complex){
        const sizeMap=p.complex.sizes;
        const scratch=new Map<string,GPUTexture>();
        for(const [key,dims] of Object.entries(sizeMap))scratch.set(key,this.adjustmentScratch(key,dims[0],dims[1]));
        const outputIdx=1-this.readIdx;
        const tex=(key:string)=>key==="input"?this.t.accum[this.readIdx]!:key==="output"?this.t.accum[outputIdx]!:scratch.get(key)!;
        for(const step of p.complex.passes)this.adjustmentPass(step.uniform,tex(step.src),tex(step.dst),step.aux?tex(step.aux):undefined);
        this.readIdx=outputIdx;
      }else for(const u of p.uniforms!){
        const writeIdx=1-this.readIdx;
        this.adjustmentPass(u,this.t.accum[this.readIdx]!,this.t.accum[writeIdx]!);
        this.readIdx=writeIdx;
      }
    }
  }

  private adjustmentScratch(key:string,w:number,h:number):GPUTexture {
    const pool=this.t.adjustmentScratch, old=pool.get(key);
    if(old?.w===w&&old.h===h)return old.tex;
    let bytes=w*h*4;
    for(const [k,v] of pool)if(k!==key)bytes+=v.w*v.h*4;
    if(bytes>128*1024*1024||w>this.s.device.limits.maxTextureDimension2D||h>this.s.device.limits.maxTextureDimension2D)
      throw new Error("WebGPU adjustment: scratch budget exceeded");
    if(old){this.submit();old.tex.destroy();pool.delete(key);}
    const tex=makeTexture(this.s.device,w,h,"mafter-adjustment-"+key);
    pool.set(key,{w,h,tex});return tex;
  }

  private adjustmentPass(u:Float32Array<ArrayBuffer>,src:GPUTexture,dst:GPUTexture,aux=src):void {
    if(src===dst||aux===dst)throw new Error("WebGPU adjustment: feedback alias");
    this.endNormalPass();
    const i=this.takeSlot(),params=this.s.adjustmentParams[i]!;
    this.s.device.queue.writeBuffer(params,0,u);
    const bind=this.s.device.createBindGroup({
      layout:this.s.adjustmentPipeline.getBindGroupLayout(0),
      entries:[
        {binding:0,resource:src.createView()},{binding:1,resource:{buffer:params}},
        {binding:2,resource:this.s.adjustmentSampler},{binding:3,resource:aux.createView()},
      ],
    });
    pass(this.encoder,dst.createView(),this.s.adjustmentPipeline,bind);
    stats.adjustmentPasses++;
    this.opaque=false;
    this.sorterInputComparable=false;
  }

  /** A complete layer matte result, not source-over. Inputs are immutable same-size canvases. */
  async drawTrackMatte(fill:HTMLCanvasElement,matte:HTMLCanvasElement,mode:TrackMatteMode):Promise<void>{
    this.assertOpen();
    if(fill.width!==this.nw||fill.height!==this.nh||matte.width!==this.nw||matte.height!==this.nh)
      throw new Error("WebGPU matte dimension mismatch");
    const state=this.s,device=state.device;
    state.mattePipeline??=(async()=>{
      device.pushErrorScope("validation");
      let pipeline:GPURenderPipeline|null=null;
      try{
        const module=device.createShaderModule({code:TRACK_MATTE_WGSL});
        pipeline=await device.createRenderPipelineAsync({layout:"auto",vertex:{module,entryPoint:"vs"},
          fragment:{module,entryPoint:"fs",targets:[{format:TEX_FORMAT}]},primitive:{topology:"triangle-list"}});
      }catch{recordWebGpuFailure("matte-pipeline");}
      if(await device.popErrorScope())pipeline=null;
      return pipeline;
    })();
    const pipeline=await state.mattePipeline;
    if(!pipeline)throw new Error("WebGPU matte pipeline unavailable");
    this.endNormalPass();
    // Reserve two consecutive unique upload slots (no rollover between them).
    if(this.slot+2>POOL_SIZE)this.submit();
    const a=this.takeSlot(),b=this.takeSlot();
    const fillTex=this.t.src[a]!,matteTex=this.t.src[b]!,params=state.params[a]!;
    this.upload(fill,fillTex);this.upload(matte,matteTex);
    device.queue.writeBuffer(params,0,new Uint32Array([Number(isLumaTrackMatte(mode)),Number(isInvertedTrackMatte(mode)),0,0]));
    const writeIdx=1-this.readIdx;
    const bind=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:fillTex.createView()},{binding:1,resource:matteTex.createView()},{binding:2,resource:{buffer:params}},
    ]});
    pass(this.encoder,this.t.accum[writeIdx]!.createView(),pipeline,bind);
    this.readIdx=writeIdx;this.opaque=false;stats.mattePasses++;
  }

  private async applyPixelSorter(props: ExportChain["rasterChain"][number]["effect"]["props"]): Promise<void> {
    const p=parsePixelSortParams(props);
    if(isPixelSortIdentity(p))return;
    const vertical=p.direction==="vertical";
    const length=vertical?this.nh:this.nw, lines=vertical?this.nw:this.nh;
    if(length<=1)return;
    if((!this.sorterInputComparable&&!isWebGpuMixedSorterEnabled())||length>this.s.pixelSortCapacity||lines>this.s.device.limits.maxComputeWorkgroupsPerDimension){
      recordWebGpuFailure("pixel-sort-unsupported");
      throw new Error("WebGPU PixelSorter: previous filter or device limit");
    }
    const state=this.s;
    // First sorter use compiles the optional shader, without slowing ordinary compositor startup.
    const alpha=!this.opaque;
    const field=alpha?"pixelSortAlphaPipeline":"pixelSortPipeline";
    state[field]??=(async()=>{
      const device=state.device;
      device.pushErrorScope("validation");
      let pipeline:GPUComputePipeline|null=null;
      try {
        if(alpha&&!state.pixelSortAlphaLut){
          const report=(reason: string)=>recordWebGpuFailure(`pixel-sort-alpha-lut-${reason}`);
          const lut=calibratePixelSortAlphaLut(report) ?? await calibrateMeasuredPixelSortAlphaLut(device,report);
          if(!lut){
            recordWebGpuFailure("pixel-sort-alpha-calibration");
            throw new Error("Canvas2D alpha calibration incompatible");
          }
          const tex=device.createTexture({size:[256,256],format:"r8unorm",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST,label:"mafter-sort-alpha-lut"});
          device.queue.writeTexture({texture:tex},lut,{bytesPerRow:256},[256,256]);
          state.pixelSortAlphaLut=tex;
        }
        pipeline=await device.createComputePipelineAsync({layout:"auto",compute:{
          module:device.createShaderModule({code:pixelSortShader(state.pixelSortCapacity,alpha)}),entryPoint:"main",
        }});
      } catch(error){console.warn("WebGPU PixelSorter pipeline:",error);recordWebGpuFailure("pixel-sort-pipeline");}
      const validationError=await device.popErrorScope();
      if(validationError){
        console.warn("WebGPU PixelSorter validation:",validationError.message);
        recordWebGpuFailure(alpha?"pixel-sort-alpha-validation":"pixel-sort-opaque-validation");
        pipeline=null;
      }
      return pipeline;
    })();
    const pipeline=await state[field];
    if(!pipeline)throw new Error("WebGPU PixelSorter: pipeline unavailable");
    this.endNormalPass();
    const slot=this.takeSlot(),buffer=this.s.adjustmentParams[slot]!;
    const writeIdx=1-this.readIdx,device=this.s.device;
    device.queue.writeBuffer(buffer,0,pixelSortUniform(p,length));
    const bind=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:this.t.accum[this.readIdx]!.createView()},
      {binding:1,resource:this.t.accum[writeIdx]!.createView()},
      {binding:2,resource:{buffer}},
      ...(alpha?[{binding:3,resource:state.pixelSortAlphaLut!.createView()}]:[]),
    ]});
    const compute=this.encoder.beginComputePass();
    compute.setPipeline(pipeline);compute.setBindGroup(0,bind);compute.dispatchWorkgroups(lines);compute.end();
    this.readIdx=writeIdx;stats.pixelSortPasses++;
  }

  private applyMosaic(blockSize: number): void {
    if (blockSize <= 1) return; // CPU blockAverage と同じく no-op。
    this.sorterInputComparable=false;
    this.endNormalPass();
    const { device } = this.s;
    const bw = Math.ceil(this.nw / blockSize);
    const bh = Math.ceil(this.nh / blockSize);
    // temp texture は 1 枚なので、前の mosaic pass が submit 前なら先に流す（同じ temp を上書きしない）。
    if (this.s.mosaicTemp && this.mosaicPending) this.submit();
    const temp = ensureMosaicTemp(this.s, bw, bh);
    const i = this.takeSlot();
    const paramBuf = this.s.params[i]!;
    device.queue.writeBuffer(paramBuf, 0, new Int32Array([this.nw, this.nh, blockSize, 0]));
    const writeIdx = 1 - this.readIdx;
    const downBind = device.createBindGroup({
      layout: this.s.mosaicDownPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.t.accum[this.readIdx]!.createView() },
        { binding: 1, resource: { buffer: paramBuf } },
      ],
    });
    const upBind = device.createBindGroup({
      layout: this.s.mosaicUpPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: temp.tex.createView() },
        { binding: 1, resource: { buffer: paramBuf } },
      ],
    });
    pass(this.encoder, temp.tex.createView(), this.s.mosaicDownPipeline, downBind);
    pass(this.encoder, this.t.accum[writeIdx]!.createView(), this.s.mosaicUpPipeline, upBind);
    this.mosaicPending = true;
    this.readIdx = writeIdx;
  }

  private mosaicPending = false;

  /**
   * 記録済みの命令を submit し、検証 / OOM エラーを確認する（async）。エラーなら throw（呼び出し側が
   * WebGL2 / Canvas2D へ fallback）。readback mode ではここで buffer を読み戻して 2D canvas を作る。
   * 結果は持続する accumulator texture にあるので、ここで task をまたいでも失われない。
   */
  async settle(): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    const t0 = performance.now();
    try {
      await this.settleInner();
    } finally {
      stats.settleMs += performance.now() - t0;
    }
  }

  private async settleInner(): Promise<void> {
    const { device } = this.s;
    const readback = this.s.output === "readback";
    this.endNormalPass();
    if (readback) {
      const t = this.t;
      pass(this.encoder, t.straight!.createView(), this.s.unpremultPipeline, t.unpremultBind![this.readIdx]!);
      this.encoder.copyTextureToBuffer(
        { texture: t.straight! },
        { buffer: t.readBuffer!, bytesPerRow: t.bytesPerRow },
        [this.nw, this.nh],
      );
    }
    this.submit();
    if (deferredRun && !readback) {
      await this.deferSettle(deferredRun);
      return;
    }
    const validation = await device.popErrorScope();
    const oom = await device.popErrorScope();
    if (validation || oom || this.s.broken) {
      const reason = validation ? "validation" : oom ? "out-of-memory" : "device-lost";
      recordWebGpuFailure(reason);
      throw new Error(`WebGpuCompositor: ${reason}: ${(validation ?? oom)?.message ?? this.s.lastError ?? ""}`);
    }
    if (readback) {
      const t1 = performance.now();
      this.readbackCanvas = await this.readBack();
      stats.readbackMs += performance.now() - t1;
    }
  }

  /** エラー確認を後回しにし、先行フレームが上限に達したときだけ最も古いものの完了を待つ。 */
  private async deferSettle(run: DeferredRun): Promise<void> {
    const { s } = this;
    run.pending.push(Promise.all([
      s.device.popErrorScope(),
      s.device.popErrorScope(),
      s.device.queue.onSubmittedWorkDone(),
    ]).then(
      ([validation, oom]) => (validation ?? oom)?.message ?? (s.broken ? s.lastError ?? "device lost" : null),
      (e: unknown) => String(e),
    ));
    stats.deferredFrames += 1;
    while (run.pending.length >= framesInFlight()) await awaitOldestDeferred(run);
  }

  private async readBack(): Promise<HTMLCanvasElement> {
    const t = this.t;
    const buf = t.readBuffer!;
    await buf.mapAsync(GPUMapMode.READ);
    try {
      const src = new Uint8Array(buf.getMappedRange());
      const img = new ImageData(this.nw, this.nh);
      const rowBytes = this.nw * 4;
      for (let y = 0; y < this.nh; y++) {
        img.data.set(src.subarray(y * t.bytesPerRow, y * t.bytesPerRow + rowBytes), y * rowBytes);
      }
      const out = document.createElement("canvas");
      out.width = this.nw;
      out.height = this.nh;
      out.getContext("2d")!.putImageData(img, 0, 0);
      stats.readbackFrames += 1;
      return out;
    } finally {
      buf.unmap();
    }
  }

  /**
   * canvas mode: accumulator を出力 canvas に提示し、同一 task 内で 2D canvas へ複製して返す
   * （`copyToCanvas2d=false` なら WebGPU canvas 自体を返す・VideoFrame 化は呼び出し側が同じ task 内で）。
   * readback mode: settle() で作った 2D canvas を返す（lifetime の制約なし）。
   */
  finish(copyToCanvas2d = true): HTMLCanvasElement {
    if (this.done) throw new Error("WebGpuCompositor: finish already called");
    this.done = true;
    const t0 = performance.now();
    try {
      if (!this.settled) throw new Error("WebGpuCompositor: settle() must be awaited before finish()");
      stats.frames += 1;
      if (this.readbackCanvas) {
        publishStats();
        return this.readbackCanvas;
      }
      const { device } = this.s;
      const canvas = this.s.canvas!;
      const context = this.s.context!;
      if (canvas.width !== this.nw || canvas.height !== this.nh) {
        canvas.width = this.nw;
        canvas.height = this.nh;
      }
      const encoder = device.createCommandEncoder();
      pass(encoder, context.getCurrentTexture().createView(), this.s.presentPipeline, this.t.presentBind[this.readIdx]!);
      device.queue.submit([encoder.finish()]);
      stats.submits += 1;
      if (!copyToCanvas2d) {
        stats.directSurfaceFrames += 1;
        publishStats();
        return canvas;
      }
      publishStats();
      const out = document.createElement("canvas");
      out.width = this.nw;
      out.height = this.nh;
      // premultiplied な WebGPU canvas → 2D canvas（straight）への変換はブラウザが行う（GL 版と同じ）。
      out.getContext("2d")!.drawImage(canvas, 0, 0);
      return out;
    } finally {
      stats.finishMs += performance.now() - t0;
      inUse = false;
    }
  }

  /** finish 前に例外離脱したとき: エラースコープを閉じてロックを解放する。 */
  abort(): void {
    if (!this.settled) {
      this.settled = true;
      const { device } = this.s;
      void device.popErrorScope().catch(() => null);
      void device.popErrorScope().catch(() => null);
    }
    this.done = true;
    inUse = false;
  }
}

function numProp(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** "transparent" | "#rrggbb" | "rgb(...)" を [r,g,b,a] 0..1 に（WebGl2Compositor と同じ規則）。 */
function parseBg(bg: string): [number, number, number, number] {
  if (!bg || bg === "transparent") return [0, 0, 0, 0];
  const hex = /^#([0-9a-f]{6})$/i.exec(bg);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const rgb = /rgba?\(([^)]+)\)/i.exec(bg);
  if (rgb) {
    const p = rgb[1]!.split(",").map((x) => parseFloat(x.trim()));
    return [(p[0] ?? 0) / 255, (p[1] ?? 0) / 255, (p[2] ?? 0) / 255, p[3] ?? 1];
  }
  return [0, 0, 0, 0];
}


/** Snapshot seam: no GPU lock is queued behind an in-flight export; CPU replay is safe. */
export async function tryWebGpuTrackMatte(fill:HTMLCanvasElement,matte:HTMLCanvasElement,mode:TrackMatteMode):Promise<HTMLCanvasElement|null>{
  if(!isWebGpuCompositorEnabled()||!(globalThis as {__mafterWebGpuMatte?:boolean}).__mafterWebGpuMatte)return null;
  if(!await ensureWebGpuCompositor()||!canUseWebGpuCompositor())return null;
  let gpu:WebGpuCompositor|null=null;
  try{
    gpu=new WebGpuCompositor(fill.width,fill.height,"transparent");
    await gpu.drawTrackMatte(fill,matte,mode);await gpu.settle();return gpu.finish();
  }catch{gpu?.abort();recordWebGpuFailure("matte-fallback");return null;}
}
