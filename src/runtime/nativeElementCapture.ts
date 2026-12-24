// #78 Phase 1 — HTML-in-Canvas（Chrome 157+）による native DOM capture。
//
// foreignObject 経路（XMLSerializer → base64 SVG → <img> decode → drawImage）を、対応ブラウザでは
// `<canvas content="drawable">` + `drawElementImage()` に置き換える。対象は exportComposite の
// root 一括 capture と per-layer capture だけ（nested composite / matte / effect raster は対象外）。
// 戻り値は従来どおり HTMLCanvasElement。失敗・非対応は null と理由を返し、呼び出し側が foreignObject へ戻す。
//
// なぜ clone を「接続して」描くか:
//   - native API は描画済み（paint record を持つ）drawable 子孫しか描けない。未接続の clone は使えない。
//   - per-layer capture はレイヤを root の兄弟から切り離す必要がある。export 用 live DOM を
//     visibility トグル等で破壊的に操作すると、過去のちらつき（§27.4）を再導入する。
//   そこで捕獲対象を毎回新しく clone し、root と同じ perspective を持つ full-frame wrapper に入れて
//   使い捨ての drawable canvas に接続する。新規要素なので「前フレームの snapshot の誤用」は起きない
//   （paint 前に描こうとすると "No cached paint record" で throw → fallback）。
//
// clone は wrapper の shadow root に入れる。clone 内の <style>（HTML comp 等）がページへ漏れず、
// ページの stylesheet も clone に効かない（foreignObject と同じ「inline style だけの世界」）。
// HTML comp の shadow root は flatten せず shadow root として再構築する（スコープ保持）。
//
// 実測（Chromium 158）で得た制約:
//   - canvas が viewport の完全に外（例: left:-9999px）だと paint は来るが snapshot が**空**になる
//     （例外なし）。よって capture canvas は viewport 原点に opacity:0 で置く。
//   - visibility:hidden だと paint record が作られず throw する。opacity:0 は描ける。
//   - backdrop-filter / perspective / preserve-3d は snapshot に反映される（foreignObject は
//     backdrop-filter を落とす）。

import {
  hasSplitAlphaCanvas,
  SPLIT_ALPHA_MASK_SCRATCH_CLASS,
  SPLIT_ALPHA_VIDEO_CLASS,
} from "./videoSplitAlpha";
import { hasPackedAlphaCanvas } from "./videoPackedAlpha";

/** capture 方式（staticLayerCaptureCache の key・計測に使う。project.json には保存しない）。 */
export type CaptureMethod = "native" | "foreignObject";

/** native capture を使わなかった / 使えなかった理由。 */
export type NativeCaptureFallbackReason =
  | "disabled"
  | "unsupported-api"
  | "document-hidden"
  | "probe-failed"
  | "cross-origin-content"
  | "clone-failed"
  | "paint-timeout"
  | "draw-failed"
  | "readback-blocked"
  | "aborted";

export interface NativeCaptureStats {
  /** native capture の結果を返した回数（呼び出し側はそれを最終出力に使う）。 */
  hits: number;
  /** fallback した回数（理由別）。 */
  fallbacks: Partial<Record<NativeCaptureFallbackReason, number>>;
  /** native capture 1 回あたりの所要時間合計（ms・hit のみ）。 */
  captureMsTotal: number;
  /** root 一括 / per-layer の hit 内訳。 */
  rootHits: number;
  layerHits: number;
  /** #78 Phase 2: drawElementImageToTexture で GPU へ直接転送した回数。 */
  textureUploads: number;
  /** 直接転送に失敗し、同じ snapshot を canvas へ replay した回数。 */
  sourceReplays: number;
  /**
   * 時間内訳（ms 合計・hit / miss を問わず prepare を通った分）。最適化の前に律速を特定するため:
   * 複製と接続（同期）/ img decode・video 現フレームの待ち / paint 待ち / drawElementImage。
   * per-layer は同じ task で並行に走るので、paint 待ちは「レイヤ数 × 1 回の rendering update」ではなく
   * 重なった待ちの合計である点に注意（frame 単位の wall-clock は呼び出し側で測る）。
   */
  cloneMsTotal: number;
  mediaWaitMsTotal: number;
  paintWaitMsTotal: number;
  drawMsTotal: number;
}

export type NativeCaptureResult =
  | { ok: true; canvas: HTMLCanvasElement }
  | { ok: false; reason: NativeCaptureFallbackReason };

export interface NativeCaptureOptions {
  /** 出力 canvas 解像度（= comp ネイティブ解像度）。 */
  nw: number;
  nh: number;
  /** 背景（"transparent" なら塗らない）。 */
  bg: string;
  /** root と同じ perspective（per-layer の 3D 射影保持）。空なら wrapper に付けない。 */
  perspective?: string;
  perspectiveOrigin?: string;
  /** 計測内訳用。 */
  kind: "root" | "layer";
  /** paint を待つ上限（ms）。既定 NATIVE_CAPTURE_PAINT_TIMEOUT_MS。 */
  timeoutMs?: number;
}

/** paint が来ない（hidden / background / headless 等）ときの上限。超えたら fallback。 */
export const NATIVE_CAPTURE_PAINT_TIMEOUT_MS = 1000;

const CAPTURE_CANVAS_CLASS = "mafter-native-capture";

interface CaptureCanvasPrototype {
  captureElementImage?: unknown;
  requestPaint?: unknown;
}
interface DrawElementContext {
  drawElementImage?: unknown;
}
type DrawableCanvas = HTMLCanvasElement & { requestPaint(): void; onpaint: ((ev: Event) => void) | null };
type DrawElementImage = (element: Element, dx: number, dy: number, dw: number, dh: number) => void;

const stats: NativeCaptureStats = {
  hits: 0, fallbacks: {}, captureMsTotal: 0, rootHits: 0, layerHits: 0, textureUploads: 0, sourceReplays: 0,
  cloneMsTotal: 0, mediaWaitMsTotal: 0, paintWaitMsTotal: 0, drawMsTotal: 0,
};

function publishStats(): void {
  (globalThis as { __mafterNativeCaptureStats?: NativeCaptureStats }).__mafterNativeCaptureStats = stats;
}

function recordFallback(reason: NativeCaptureFallbackReason): NativeCaptureResult {
  stats.fallbacks[reason] = (stats.fallbacks[reason] ?? 0) + 1;
  publishStats();
  return { ok: false, reason };
}

/** 計測値のスナップショット（bench / verify 用）。 */
export function getNativeCaptureStats(): NativeCaptureStats {
  return { ...stats, fallbacks: { ...stats.fallbacks } };
}

export function resetNativeCaptureStats(): void {
  stats.hits = 0;
  stats.fallbacks = {};
  stats.captureMsTotal = 0;
  stats.cloneMsTotal = 0;
  stats.mediaWaitMsTotal = 0;
  stats.paintWaitMsTotal = 0;
  stats.drawMsTotal = 0;
  stats.rootHits = 0;
  stats.layerHits = 0;
  stats.textureUploads = 0;
  stats.sourceReplays = 0;
  publishStats();
}

/**
 * 実行時 kill switch（非直列化）。`globalThis.__mafterNativeCapture = false` で foreignObject に固定
 * （A/B bench・不具合切り分け用）。既定は有効（対応ブラウザでのみ実際に使われる）。
 */
export function isNativeCaptureEnabled(): boolean {
  return (globalThis as { __mafterNativeCapture?: unknown }).__mafterNativeCapture !== false;
}

/**
 * API の存在だけを見る機能検出（UA / version は見ない）。旧 origin-trial 名（layoutsubtree /
 * drawElement）には依存しない。
 */
export function hasNativeCaptureApi(): boolean {
  if (typeof document === "undefined" || typeof HTMLCanvasElement === "undefined") return false;
  if (typeof CanvasRenderingContext2D === "undefined") return false;
  const proto = HTMLCanvasElement.prototype as unknown as CaptureCanvasPrototype;
  const ctxProto = CanvasRenderingContext2D.prototype as unknown as DrawElementContext;
  return typeof proto.requestPaint === "function"
    && typeof proto.captureElementImage === "function"
    && "onpaint" in HTMLCanvasElement.prototype
    && typeof ctxProto.drawElementImage === "function";
}

let probePromise: Promise<boolean> | null = null;
let probeFailure: NativeCaptureFallbackReason | null = null;

/** テスト用: probe 結果を捨てる。 */
export function __resetNativeCaptureProbe(): void {
  probePromise = null;
  probeFailure = null;
}

function createCaptureCanvas(nw: number, nh: number): DrawableCanvas {
  const canvas = document.createElement("canvas") as DrawableCanvas;
  canvas.setAttribute("content", "drawable");
  canvas.className = CAPTURE_CANVAS_CLASS;
  canvas.width = nw;
  canvas.height = nh;
  // viewport 原点に置く（完全に viewport 外だと snapshot が空になる）。opacity:0 は描画可能。
  canvas.style.cssText = [
    "position:fixed",
    "left:0",
    "top:0",
    `width:${nw}px`,
    `height:${nh}px`,
    "opacity:0",
    "pointer-events:none",
    "z-index:-2147483647",
  ].join(";");
  canvas.setAttribute("aria-hidden", "true");
  return canvas;
}

function waitForPaint(canvas: DrawableCanvas, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      canvas.onpaint = null;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    canvas.onpaint = () => finish(true);
    try {
      canvas.requestPaint();
    } catch {
      finish(false);
    }
  });
}

/**
 * 1 回だけ実機 probe する: drawable canvas に既知色の要素を描いて読み戻す。API があっても
 * snapshot が空 / readback 不可 / paint が来ない環境では native を使わない。
 */
export function ensureNativeCaptureReady(): Promise<boolean> {
  if (probePromise) return probePromise;
  probePromise = (async () => {
    if (!hasNativeCaptureApi()) {
      probeFailure = "unsupported-api";
      return false;
    }
    const canvas = createCaptureCanvas(4, 4);
    const host = document.createElement("div");
    host.setAttribute("drawable", "");
    host.style.cssText = "width:4px;height:4px;background:rgb(255,0,0)";
    canvas.appendChild(host);
    document.body.appendChild(canvas);
    try {
      if (!(await waitForPaint(canvas, NATIVE_CAPTURE_PAINT_TIMEOUT_MS))) {
        probeFailure = "probe-failed";
        return false;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        probeFailure = "probe-failed";
        return false;
      }
      (ctx as unknown as { drawElementImage: DrawElementImage }).drawElementImage(host, 0, 0, 4, 4);
      let px: Uint8ClampedArray;
      try {
        px = ctx.getImageData(1, 1, 1, 1).data;
      } catch {
        probeFailure = "readback-blocked";
        return false;
      }
      if (px[0]! < 250 || px[1]! > 5 || px[3]! < 250) {
        probeFailure = "probe-failed";
        return false;
      }
      return true;
    } catch {
      probeFailure = "probe-failed";
      return false;
    } finally {
      canvas.remove();
    }
  })();
  return probePromise;
}

/** native capture が今使えるか（使えなければ理由）。probe 済みでなければ probe する。 */
async function readiness(): Promise<NativeCaptureFallbackReason | null> {
  if (!isNativeCaptureEnabled()) return "disabled";
  if (!hasNativeCaptureApi()) return "unsupported-api";
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return "document-hidden";
  const ok = await ensureNativeCaptureReady();
  return ok ? null : (probeFailure ?? "probe-failed");
}

const SAFE_URL_PREFIXES = ["data:", "blob:"];

function isSameOriginUrl(raw: string): boolean {
  if (!raw) return true;
  if (SAFE_URL_PREFIXES.some((p) => raw.startsWith(p))) return true;
  try {
    return new URL(raw, document.baseURI).origin === location.origin;
  } catch {
    return false;
  }
}

/**
 * snapshot は cross-origin 内容を描かない（read-back 保護）。無言の描画欠落を避けるため、
 * 該当しうる要素があれば native を使わず明示 fallback する。
 */
function hasCrossOriginContent(root: Element | ShadowRoot): boolean {
  if (root.querySelector("iframe, object, embed")) return true;
  for (const img of root.querySelectorAll("img")) {
    if (!isSameOriginUrl(img.currentSrc || img.getAttribute("src") || "")) return true;
  }
  for (const img of root.querySelectorAll("image")) {
    const href = img.getAttribute("href") ?? img.getAttribute("xlink:href") ?? "";
    if (!isSameOriginUrl(href)) return true;
  }
  for (const el of root.querySelectorAll("*")) {
    const sr = (el as HTMLElement).shadowRoot;
    if (sr && hasCrossOriginContent(sr)) return true;
  }
  return false;
}

/** 解決済み video の現在フレームを同寸 canvas に焼く（foreignObject 経路の inlineVideoFrames と同じ寸法規則）。 */
function videoFrameCanvas(video: HTMLVideoElement): HTMLCanvasElement | null {
  let dw = video.clientWidth > 0 ? Math.round(video.clientWidth) : video.videoWidth;
  let dh = video.clientHeight > 0 ? Math.round(video.clientHeight) : video.videoHeight;
  if (dw <= 0 || dh <= 0) {
    const sw = parseInt(video.style.width, 10);
    const sh = parseInt(video.style.height, 10);
    if (sw > 0) dw = sw;
    if (sh > 0) dh = sh;
  }
  if (dw <= 0 || dh <= 0) {
    const aw = parseInt(video.getAttribute("width") ?? "", 10);
    const ah = parseInt(video.getAttribute("height") ?? "", 10);
    if (aw > 0) dw = aw;
    if (ah > 0) dh = ah;
  }
  // decode 未完了の <video> を残すと黒矩形で下層を覆う（foreignObject 経路と同じ扱いで除去）。
  if (dw <= 0 || dh <= 0 || video.readyState < 2) return null;
  const canvas = document.createElement("canvas");
  canvas.width = dw;
  canvas.height = dh;
  canvas.getContext("2d")!.drawImage(video, 0, 0, dw, dh);
  return canvas;
}

function copyAttributes(from: Element, to: Element): void {
  for (const attr of from.attributes) to.setAttribute(attr.name, attr.value);
}

/**
 * capture 用 clone。cloneNode は canvas bitmap / video の現在フレームを複製しないため、source と
 * 並行に辿って直接コピーする（base64 / JPEG を介さない）。shadow root は shadow root として再構築。
 * split/packed alpha の扱いは foreignObject 経路（inlineVideoFrames / inlineCanvasBitmaps）と揃える。
 */
function cloneForCapture(node: Node, pending: Promise<unknown>[]): Node | null {
  if (!(node instanceof Element)) return node.cloneNode(false);

  if (node instanceof HTMLCanvasElement) {
    if (node.classList.contains(SPLIT_ALPHA_MASK_SCRATCH_CLASS)) return null;
    const c = document.createElement("canvas");
    copyAttributes(node, c);
    c.width = node.width;
    c.height = node.height;
    if (node.width > 0 && node.height > 0) {
      c.getContext("2d")!.drawImage(node, 0, 0);
    }
    return c;
  }

  if (node instanceof HTMLVideoElement) {
    if (node.classList.contains(SPLIT_ALPHA_VIDEO_CLASS)) return null;
    const parent = node.parentElement;
    if (parent && (hasSplitAlphaCanvas(parent) || hasPackedAlphaCanvas(parent))) return null;
    const frame = videoFrameCanvas(node);
    if (!frame) return null;
    const style = node.getAttribute("style");
    if (style) frame.setAttribute("style", style);
    const cls = node.getAttribute("class");
    if (cls) frame.setAttribute("class", cls);
    return frame;
  }

  const clone = node.cloneNode(false) as Element;
  if (clone instanceof HTMLImageElement && clone.getAttribute("src")) {
    // 同一 URL は live 側で decode 済み（memory cache）。paint 前に decode 完了を保証する。
    pending.push(clone.decode().catch(() => undefined));
  }
  const shadow = (node as HTMLElement).shadowRoot;
  if (shadow) {
    const cloneShadow = (clone as HTMLElement).attachShadow({ mode: "open" });
    for (const child of shadow.childNodes) {
      const c = cloneForCapture(child, pending);
      if (c) cloneShadow.appendChild(c);
    }
  }
  for (const child of node.childNodes) {
    const c = cloneForCapture(child, pending);
    if (c) clone.appendChild(c);
  }
  return clone;
}

interface PreparedCapture {
  canvas: DrawableCanvas;
  host: HTMLElement;
  ctx: CanvasRenderingContext2D;
  nw: number;
  nh: number;
  t0: number;
}

function detachCapture(canvas: HTMLCanvasElement, host: HTMLElement): void {
  host.remove();
  canvas.remove();
  // 接続を外した後も content="drawable" が残ると再接続時に意味を持つので外しておく。
  canvas.removeAttribute("content");
  canvas.removeAttribute("class");
  canvas.removeAttribute("style");
  canvas.removeAttribute("aria-hidden");
}

function recordHit(kind: NativeCaptureOptions["kind"], t0: number): void {
  stats.hits += 1;
  if (kind === "root") stats.rootHits += 1;
  else stats.layerHits += 1;
  stats.captureMsTotal += performance.now() - t0;
  publishStats();
}

/**
 * clone → 接続 → paint 待ちまで。成功時は host が描画済み drawable として canvas に接続された
 * ままで返る（呼び出し側が draw / texture 転送してから detachCapture する）。
 */
async function prepareNativeCapture(
  source: HTMLElement,
  options: NativeCaptureOptions,
): Promise<PreparedCapture | NativeCaptureFallbackReason> {
  const notReady = await readiness();
  if (notReady) return notReady;
  if (hasCrossOriginContent(source)) return "cross-origin-content";

  const t0 = performance.now();
  const nw = Math.max(1, Math.round(options.nw));
  const nh = Math.max(1, Math.round(options.nh));

  const pending: Promise<unknown>[] = [];
  let cloned: Node | null;
  try {
    cloned = cloneForCapture(source, pending);
  } catch {
    return "clone-failed";
  }
  if (!cloned) return "clone-failed";

  const canvas = createCaptureCanvas(nw, nh);
  const host = document.createElement("div");
  host.setAttribute("drawable", "");
  host.style.cssText = `position:relative;width:${nw}px;height:${nh}px;overflow:hidden`;
  const shadow = host.attachShadow({ mode: "open" });
  const frame = document.createElement("div");
  // root と同じ perspective context（captureLayerWithPerspective の wrapper と同じ意味）。
  frame.style.cssText = [
    "position:absolute",
    "top:0",
    "left:0",
    `width:${nw}px`,
    `height:${nh}px`,
    options.perspective ? `perspective:${options.perspective}` : "",
    options.perspective ? `perspective-origin:${options.perspectiveOrigin || "50% 50%"}` : "",
  ].filter(Boolean).join(";");
  frame.appendChild(cloned);
  shadow.appendChild(frame);
  canvas.appendChild(host);
  document.body.appendChild(canvas);

  let ok = false;
  try {
    // drawElementImageToTexture は「rendering context を持つ canvas」の子孫しか受け付けない。
    const ctx = canvas.getContext("2d");
    if (!ctx) return "draw-failed";
    const t1 = performance.now();
    stats.cloneMsTotal += t1 - t0;
    if (pending.length > 0) await Promise.all(pending);
    const t2 = performance.now();
    stats.mediaWaitMsTotal += t2 - t1;
    const painted = await waitForPaint(canvas, options.timeoutMs ?? NATIVE_CAPTURE_PAINT_TIMEOUT_MS);
    stats.paintWaitMsTotal += performance.now() - t2;
    if (!painted) return "paint-timeout";
    ok = true;
    return { canvas, host, ctx, nw, nh, t0 };
  } finally {
    if (!ok) detachCapture(canvas, host);
  }
}

function drawPrepared(p: PreparedCapture, bg: string): boolean {
  if (bg !== "transparent") {
    p.ctx.fillStyle = bg;
    p.ctx.fillRect(0, 0, p.nw, p.nh);
  }
  const t0 = performance.now();
  try {
    (p.ctx as unknown as { drawElementImage: DrawElementImage }).drawElementImage(p.host, 0, 0, p.nw, p.nh);
    return true;
  } catch {
    return false;
  } finally {
    stats.drawMsTotal += performance.now() - t0;
  }
}

/**
 * `source` を native capture して nw×nh の canvas を返す（返す canvas は DOM から外し済み）。
 * root 一括 capture では source = DomRenderer root、per-layer では source = layer div。
 *
 * 同期: 呼び出し側が renderFrame → flushRasterEffects / flushVideoFrames 済みであること。
 * ここで clone（= その時点の DOM・media 状態の固定）→ 接続 → requestPaint → paint → draw。
 * 同じ task 内で複数呼べば 1 回の rendering update で全 snapshot が揃う（per-layer の一括化）。
 */
export async function captureElementNative(
  source: HTMLElement,
  options: NativeCaptureOptions,
): Promise<NativeCaptureResult> {
  const p = await prepareNativeCapture(source, options);
  if (typeof p === "string") return recordFallback(p);
  let drawn: boolean;
  try {
    drawn = drawPrepared(p, options.bg);
  } finally {
    // canvas bitmap は DOM から外しても残る。clone はここで捨てる。
    detachCapture(p.canvas, p.host);
  }
  if (!drawn) return recordFallback("draw-failed");
  recordHit(options.kind, p.t0);
  return { ok: true, canvas: p.canvas };
}

/**
 * #78 Phase 2 — GPU へ直接転送するための「描画済み drawable 要素」。`host` は paint 済みで
 * capture canvas に接続されている（`GPUQueue.drawElementImageToTexture` の source）。
 * 所有権は呼び出し側: 使い終わったら必ず `release()`。GPU 転送に失敗したら `toCanvas()` で同じ
 * snapshot を 2D canvas へ replay できる（再 capture 不要）。
 */
export interface NativeElementSource {
  readonly host: HTMLElement;
  readonly width: number;
  readonly height: number;
  /** 同じ snapshot を canvas へ描く（fallback 用・release 前のみ）。失敗時 null。 */
  toCanvas(): HTMLCanvasElement | null;
  /** GPU 転送に使ったことを計測に記録する。 */
  markTextureUpload(): void;
  /** DOM から外す（冪等）。 */
  release(): void;
}

export type NativeSourceResult =
  | { ok: true; source: NativeElementSource }
  | { ok: false; reason: NativeCaptureFallbackReason };

/** HTML-in-Canvas の WebGPU 直接入力 API があるか（機能検出のみ）。 */
export function hasDrawElementImageToTexture(): boolean {
  const q = (globalThis as { GPUQueue?: { prototype?: { drawElementImageToTexture?: unknown } } }).GPUQueue;
  return typeof q?.prototype?.drawElementImageToTexture === "function";
}

export async function captureElementNativeSource(
  source: HTMLElement,
  options: NativeCaptureOptions,
): Promise<NativeSourceResult> {
  const p = await prepareNativeCapture(source, options);
  if (typeof p === "string") return recordFallback(p) as NativeSourceResult;
  let released = false;
  let counted = false;
  const count = () => {
    if (counted) return;
    counted = true;
    recordHit(options.kind, p.t0);
  };
  const handle: NativeElementSource = {
    host: p.host,
    width: p.nw,
    height: p.nh,
    toCanvas: () => {
      if (released) return null;
      if (!drawPrepared(p, options.bg)) return null;
      count();
      stats.sourceReplays += 1;
      publishStats();
      return p.canvas;
    },
    markTextureUpload: () => {
      count();
      stats.textureUploads += 1;
      publishStats();
    },
    release: () => {
      if (released) return;
      released = true;
      detachCapture(p.canvas, p.host);
    },
  };
  return { ok: true, source: handle };
}
