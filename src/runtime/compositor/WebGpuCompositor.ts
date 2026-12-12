// #78 Phase 2 — WebGPU 合成 backend（WebGl2Compositor と同じ責務・同じ合成式）。
//
// スコープ（WebGl2Compositor の現機能の置き換えに限る。追加 effect は Phase 3）:
//   - normal + 15 CSS mix-blend-mode の z 順累積（W3C Compositing & Blending の式を WGSL で明示計算）
//   - adjustment は GPU 可能 chain（現状 mosaic のみ）だけ。それ以外は throw → 呼び出し側が fallback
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
//   - 出力 canvas の current texture は次の rendering update で失効しうる（WebGL の
//     preserveDrawingBuffer 相当は無い）。`finish()` は提示と 2D canvas への複製（または
//     VideoFrame 化される canvas の返却）を**同一 task 内**で行う。directSurface で返した canvas は
//     呼び出し側が同じ task 内（await の続きのマイクロタスク）で消費すること。

import type { BlendMode } from "../../core/schema";
import type { ExportChain } from "../exportComposite";
import type { NativeElementSource } from "../nativeElementCapture";
import type { RasterCompositor } from "./RasterCompositor";
import { blendModeToGpuId } from "./WebGL2Compositor";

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
  if (n < 0.0) { c = l + (c - l) * l / (l - n); }
  if (x > 1.0) { c = l + (c - l) * (1.0 - l) / (x - l); }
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

const PRESENT_WGSL = /* wgsl */ `
${FULLSCREEN_VS}
@group(0) @binding(0) var accum: texture_2d<f32>;
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return textureLoad(accum, vec2i(pos.xy), 0);
}
`;

const TEX_FORMAT: GPUTextureFormat = "rgba8unorm";

interface FrameTargets {
  w: number;
  h: number;
  src: GPUTexture;
  accum: [GPUTexture, GPUTexture];
  /** blend の bind group（index = 読む accumulator）。 */
  blendBind: [GPUBindGroup, GPUBindGroup];
  presentBind: [GPUBindGroup, GPUBindGroup];
}

interface MosaicTemp {
  w: number;
  h: number;
  tex: GPUTexture;
}

interface GpuState {
  device: GPUDevice;
  canvas: HTMLCanvasElement;
  context: GPUCanvasContext;
  blendPipeline: GPURenderPipeline;
  mosaicDownPipeline: GPURenderPipeline;
  mosaicUpPipeline: GPURenderPipeline;
  presentPipeline: GPURenderPipeline;
  blendParams: GPUBuffer;
  mosaicParams: GPUBuffer;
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

export interface WebGpuCompositorStats {
  frames: number;
  directSurfaceFrames: number;
  elementUploads: number;
  canvasUploads: number;
  failures: Record<string, number>;
}

const stats: WebGpuCompositorStats = {
  frames: 0, directSurfaceFrames: 0, elementUploads: 0, canvasUploads: 0, failures: {},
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
  stats.failures = {};
  publishStats();
}

async function createState(): Promise<GpuState | null> {
  const gpu = (globalThis.navigator as Navigator | undefined)?.gpu;
  if (!gpu || typeof document === "undefined") return null;
  const adapter = await gpu.requestAdapter();
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("webgpu");
  if (!context) {
    device.destroy();
    return null;
  }
  context.configure({
    device,
    format: TEX_FORMAT,
    alphaMode: "premultiplied",
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });

  const pipeline = (code: string, label: string) => {
    const module = device.createShaderModule({ code, label });
    return device.createRenderPipelineAsync({
      label,
      layout: "auto",
      vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format: TEX_FORMAT }] },
      primitive: { topology: "triangle-list" },
    });
  };
  device.pushErrorScope("validation");
  const [blendPipeline, mosaicDownPipeline, mosaicUpPipeline, presentPipeline] = await Promise.all([
    pipeline(BLEND_WGSL, "mafter-blend"),
    pipeline(MOSAIC_DOWN_WGSL, "mafter-mosaic-down"),
    pipeline(MOSAIC_UP_WGSL, "mafter-mosaic-up"),
    pipeline(PRESENT_WGSL, "mafter-present"),
  ]);
  const uniform = () => device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const blendParams = uniform();
  const mosaicParams = uniform();
  const initError = await device.popErrorScope();
  if (initError) {
    recordWebGpuFailure("init-validation");
    device.destroy();
    return null;
  }

  const s: GpuState = {
    device, canvas, context,
    blendPipeline, mosaicDownPipeline, mosaicUpPipeline, presentPipeline,
    blendParams, mosaicParams,
    targets: null, mosaicTemp: null,
    broken: false, lastError: null,
  };
  void device.lost.then((info) => {
    s.broken = true;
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
 * device / pipeline を準備する（1 回だけ・共有）。非対応・失敗・使用中は null。device lost 後は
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
  return !inUse;
}

function disposeState(): void {
  if (!state) return;
  try {
    state.targets?.src.destroy();
    state.targets?.accum.forEach((t) => t.destroy());
    state.mosaicTemp?.tex.destroy();
    state.context.unconfigure();
    state.device.destroy();
  } catch { /* best-effort */ }
  state = null;
}

/** テスト / 計測用: 共有 device を捨てる。 */
export function __disposeWebGpuCompositor(): void {
  disposeState();
  inUse = false;
}

function makeTexture(device: GPUDevice, w: number, h: number, label: string): GPUTexture {
  return device.createTexture({
    label,
    size: [w, h],
    format: TEX_FORMAT,
    // copyExternalImageToTexture / drawElementImageToTexture の転送先には RENDER_ATTACHMENT も要る。
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
  });
}

function ensureTargets(s: GpuState, w: number, h: number): FrameTargets {
  if (s.targets && s.targets.w === w && s.targets.h === h) return s.targets;
  if (s.targets) {
    s.targets.src.destroy();
    s.targets.accum.forEach((t) => t.destroy());
  }
  const { device } = s;
  const src = makeTexture(device, w, h, "mafter-src");
  const accum: [GPUTexture, GPUTexture] = [
    makeTexture(device, w, h, "mafter-accum-0"),
    makeTexture(device, w, h, "mafter-accum-1"),
  ];
  const blendBind = [0, 1].map((i) => device.createBindGroup({
    layout: s.blendPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: accum[i]!.createView() },
      { binding: 1, resource: src.createView() },
      { binding: 2, resource: { buffer: s.blendParams } },
    ],
  })) as [GPUBindGroup, GPUBindGroup];
  const presentBind = [0, 1].map((i) => device.createBindGroup({
    layout: s.presentPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: accum[i]!.createView() }],
  })) as [GPUBindGroup, GPUBindGroup];
  s.targets = { w, h, src, accum, blendBind, presentBind };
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

/** WebGPU compositor が今使えるか（ensureWebGpuCompositor 済み・未使用・device 健全）。 */
export function canUseWebGpuCompositor(): boolean {
  return !inUse && state !== null && !state.broken;
}

/**
 * WebGPU 合成 backend。construct → drawLayer / drawElementLayer / applyAdjustment → `await settle()` →
 * `finish()` の 1 パス。normal も blend shader（mode=0）で流す（GL 版のような 2 経路の使い分けは無い）。
 */
export class WebGpuCompositor implements RasterCompositor {
  private readonly s: GpuState;
  private readonly t: FrameTargets;
  private readonly nw: number;
  private readonly nh: number;
  private readIdx = 0;
  private done = false;
  private settled = false;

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
    this.t = ensureTargets(this.s, nw, nh);
    const [r, g, b, a] = parseBg(bg);
    const encoder = device.createCommandEncoder();
    const rp = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.t.accum[0].createView(),
        loadOp: "clear",
        clearValue: [r * a, g * a, b * a, a],
        storeOp: "store",
      }],
    });
    rp.end();
    device.queue.submit([encoder.finish()]);
  }

  drawLayer(sub: HTMLCanvasElement, blendMode: BlendMode): void {
    if (sub.width === 0 || sub.height === 0) return;
    this.assertOpen();
    // straight-alpha で upload（GL 版 blend パスの UNPACK_PREMULTIPLY_ALPHA=false と同じ）。
    this.s.device.queue.copyExternalImageToTexture(
      { source: sub },
      { texture: this.t.src, premultipliedAlpha: false },
      [Math.min(sub.width, this.nw), Math.min(sub.height, this.nh)],
    );
    stats.canvasUploads += 1;
    this.blendSrc(blendMode);
  }

  /**
   * HTML-in-Canvas の描画済み drawable 要素を canvas を介さず source texture へ転送して合成する
   * （`GPUQueue.drawElementImageToTexture`）。失敗時は throw（呼び出し側が同じ source を replay）。
   */
  drawElementLayer(source: NativeElementSource, blendMode: BlendMode): void {
    this.assertOpen();
    const queue = this.s.device.queue as GPUQueue & {
      drawElementImageToTexture(
        source: { source: Element },
        destination: { texture: GPUTexture; size: [number, number]; premultipliedAlpha?: boolean },
      ): void;
    };
    // 既定（premultipliedAlpha 未指定）は straight（実機確認済み）。canvas 経路と同じ規約。
    queue.drawElementImageToTexture(
      { source: source.host },
      { texture: this.t.src, size: [Math.min(source.width, this.nw), Math.min(source.height, this.nh)] },
    );
    source.markTextureUpload();
    stats.elementUploads += 1;
    this.blendSrc(blendMode);
  }

  private assertOpen(): void {
    if (this.done) throw new Error("WebGpuCompositor: finish already called");
    if (this.s.broken) throw new Error("WebGpuCompositor: device lost");
  }

  private blendSrc(blendMode: BlendMode): void {
    const { device } = this.s;
    // 小さい転送でも source texture 全面を上書きしないと前レイヤの残りが混ざる。capture canvas は常に
    // nw×nh（compositeExportFrame の契約）なので全面転送になる。
    device.queue.writeBuffer(this.s.blendParams, 0, new Int32Array([blendModeToGpuId(blendMode), 0, 0, 0]));
    const writeIdx = 1 - this.readIdx;
    const encoder = device.createCommandEncoder();
    pass(encoder, this.t.accum[writeIdx]!.createView(), this.s.blendPipeline, this.t.blendBind[this.readIdx]!);
    device.queue.submit([encoder.finish()]);
    this.readIdx = writeIdx;
  }

  async applyAdjustment(chain: ExportChain, _nw: number, _nh: number): Promise<void> {
    this.assertOpen();
    if (chain.preFilterStr || chain.postFilterStr) {
      throw new Error("WebGpuCompositor: CSS/SVG filter adjustment unsupported (CPU bridge)");
    }
    for (const entry of chain.rasterChain) {
      if (entry.effect.type !== "mosaic") {
        throw new Error(`WebGpuCompositor: raster effect '${entry.effect.type}' has no GPU pass`);
      }
      this.applyMosaic(Math.max(1, Math.round(numProp(entry.effect.props["blockSize"], 16))));
    }
  }

  private applyMosaic(blockSize: number): void {
    if (blockSize <= 1) return; // CPU blockAverage と同じく no-op。
    const { device } = this.s;
    const bw = Math.ceil(this.nw / blockSize);
    const bh = Math.ceil(this.nh / blockSize);
    const temp = ensureMosaicTemp(this.s, bw, bh);
    device.queue.writeBuffer(this.s.mosaicParams, 0, new Int32Array([this.nw, this.nh, blockSize, 0]));
    const writeIdx = 1 - this.readIdx;
    const downBind = device.createBindGroup({
      layout: this.s.mosaicDownPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.t.accum[this.readIdx]!.createView() },
        { binding: 1, resource: { buffer: this.s.mosaicParams } },
      ],
    });
    const upBind = device.createBindGroup({
      layout: this.s.mosaicUpPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: temp.tex.createView() },
        { binding: 1, resource: { buffer: this.s.mosaicParams } },
      ],
    });
    const encoder = device.createCommandEncoder();
    pass(encoder, temp.tex.createView(), this.s.mosaicDownPipeline, downBind);
    pass(encoder, this.t.accum[writeIdx]!.createView(), this.s.mosaicUpPipeline, upBind);
    device.queue.submit([encoder.finish()]);
    this.readIdx = writeIdx;
  }

  /**
   * 検証 / OOM エラーを確認する（async）。エラーなら throw（呼び出し側が WebGL2 / Canvas2D へ fallback）。
   * 結果は accumulator texture に持続しているので、ここで task をまたいでも失われない。
   */
  async settle(): Promise<void> {
    if (this.settled) return;
    this.settled = true;
    const { device } = this.s;
    const validation = await device.popErrorScope();
    const oom = await device.popErrorScope();
    if (validation || oom || this.s.broken) {
      const reason = validation ? "validation" : oom ? "out-of-memory" : "device-lost";
      recordWebGpuFailure(reason);
      throw new Error(`WebGpuCompositor: ${reason}: ${(validation ?? oom)?.message ?? this.s.lastError ?? ""}`);
    }
  }

  /**
   * accumulator を出力 canvas に提示し、同一 task 内で 2D canvas へ複製して返す。`copyToCanvas2d=false`
   * なら WebGPU canvas 自体を返す（VideoFrame 化を呼び出し側が同じ task 内で行う前提）。
   */
  finish(copyToCanvas2d = true): HTMLCanvasElement {
    if (this.done) throw new Error("WebGpuCompositor: finish already called");
    this.done = true;
    try {
      if (!this.settled) throw new Error("WebGpuCompositor: settle() must be awaited before finish()");
      const { device, canvas, context } = this.s;
      if (canvas.width !== this.nw || canvas.height !== this.nh) {
        canvas.width = this.nw;
        canvas.height = this.nh;
      }
      const encoder = device.createCommandEncoder();
      pass(encoder, context.getCurrentTexture().createView(), this.s.presentPipeline, this.t.presentBind[this.readIdx]!);
      device.queue.submit([encoder.finish()]);
      stats.frames += 1;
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
