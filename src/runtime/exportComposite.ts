// §27.4 / §27.4.1 — mp4 / png / precomp raster 用のオフDOM・ステートレス合成。
//
// 旧 export 経路（DomRenderer の forceAdjustmentRaster bake）は live DOM を毎フレーム破壊的に
// 操作（visibility トグル + raster overlay + フレーム間 raster 使い回し）していたため、非同期競合で
// 前フレームの状態が混入して「ちらつき」を生んだ。本モジュールは live render DOM を一切変更せず、
// z 昇順に累積 master canvas を組み、調整レイヤー到達点で master（= 確定済み背面ピクセル）に
// effect chain を適用する。毎フレーム fresh に組むためフレーム間状態が無く、原理的にちらつかない。
//
// §6.5b カメラ: perspective / perspective-origin は **root** に、preserve-3d も root に付く。preview では
// 全レイヤがこの perspective root の子なので、3D 層は perspective 射影され、2D 層（z=0）は無影響になる。
// よってレイヤを root から切り離して個別 capture すると 3D 層の perspective が落ちて「カメラが効いて
// いない」フレームが混入する（＝カメラのちらつき）。これを避けるため、各レイヤを **root と同じ
// perspective / perspective-origin を持つラッパ div** に入れて capture する。実測で root 一括 capture と
// 一致（同一 std）し、2D 層には無影響（perspective は 2D transform を変えない）。
//
// §23.3d / §27.4.1 軸1 ネスト comp: foreignObject ラスタ化は `backdrop-filter` を落とすため、ネスト
// comp 内の調整レイヤーは親の単一 capture では消える。そこで「調整 / CSS blend を含むネスト comp」は
// 子 comp 自身の座標系で同じ z 順コンポジタに**再帰的に**掛けて1枚の画像へ確定（precomp = 1枚・
// non-collapse）してから親レイヤーへ置く。renderNestedComp は export 時、調整 div に backdrop-filter を
// 立てず exportChain をレイヤメタ（__exportLayer）として付与し、コンテナに __nestedComposite を付ける。
// 調整も blend も無いネスト comp は従来どおり親の単一 capture に含める（3D 文脈保持の高速経路）。

import { captureElementToCanvas, flattenShadow, inlineExportMedia, svgToDataUrl } from "./rasterCapture";
import { type FilterRegion } from "./effectRaster";
import { retainedTextureBudget } from "./compositor/retainedSourceCache";
import { Canvas2DCompositor } from "./compositor/Canvas2DCompositor";
import { WebGl2Compositor, canUseGpuFilters, canUseGpuText, canUseWebGl2Compositor, isResidentLeaseActive, type ResidentLayerLease } from "./compositor/WebGL2Compositor";
import { isNestedResidentWarmEnabled, nestedResidentWarmCache, type NestedResidentWarmParts } from "./compositor/nestedResidentCache";
import { isGpuCompositorEnabled } from "./compositor/gpuCompositorFlag";
import { gpuAdjustmentCapability } from "./compositor/gpuChainCapability";
import { textInverse, textPlacement, textRasterScale, type GpuTextQuad, type TextRect } from "./compositor/gpuText";
import { imageQuad, isGpuQuadsEnabled, solidQuad, type GpuQuad } from "./compositor/gpuQuad";
import { globalPluginRegistry } from "./pluginRegistry";
import type { ResolvedEffect } from "./resolved";
import type { BlendMode } from "../core/schema";
import { videoDrawRect, type DirectVideoCaptureSource } from "./directVideoCapture";
import type { DirectSolidCaptureDescriptor } from "./directSolidCapture";
import { rgbaCss } from "./textRender";
import type { DirectImageCaptureSource } from "./directImageCapture";
import type { DirectTextCaptureSource } from "./directTextCapture";
import {
  captureElementNative,
  captureElementNativeSource,
  hasDrawElementImageToTexture,
  hasNativeCaptureApi,
  isNativeCaptureEnabled,
  type CaptureMethod,
  type NativeElementSource,
} from "./nativeElementCapture";
import {
  WebGpuCompositor,
  canUseWebGpuCompositor,
  ensureWebGpuCompositor,
  isWebGpuCompositorEnabled,
  isWebGpuDirectInputEnabled,
  recordWebGpuFailure,
} from "./compositor/WebGpuCompositor";

const XHTML = "http://www.w3.org/1999/xhtml";

/** ネスト comp コンテナに付与する属性。`"1"` = 子内に調整 / CSS blend があり再帰合成が必要。 */
export const NESTED_COMPOSITE_ATTR = "data-nested-composite";

/** §27.4 調整レイヤーの解決済み effect chain（exportComposite が背面 master に適用する）。 */
export interface ExportChain {
  /** raster section より前の CSS/SVG filter token（`url(#id)` 含む）。 */
  preFilterStr: string;
  preSvgFilters: { id: string; primitives: string }[];
  /** preFilterStr の元 effect（同順・GPU 合成用）。 */
  preFilterEffects: ResolvedEffect[];
  /** raster section より後の CSS/SVG filter token。 */
  postFilterStr: string;
  postSvgFilters: { id: string; primitives: string }[];
  postFilterEffects: ResolvedEffect[];
  /** raster 実行 effect（pixelSorter / 完全 displacement 等）。Live 調整では空。 */
  rasterChain: { effect: ResolvedEffect; def: NonNullable<ReturnType<typeof globalPluginRegistry.getEffectDef>> }[];
  region: FilterRegion;
  /** ctx.frame（raster chain の決定論評価に使用）。 */
  frame: number;
}

/** §27.4.1 z 順合成用のレイヤ記述。 */
/** Immutable C2a descriptor. Renderer owns the lease; snapshot remains valid after release. */
export interface ResidentExportLayer {
  lease: ResidentLayerLease;
  snapshot: HTMLCanvasElement;
  x: number;
  y: number;
  matrix: import("./mat4").Mat4;
  opacity: number;
  compWidth: number;
  compHeight: number;
  /** C3 warm reuse: lease は cache が所有する。フレーム終了時は `unpin` のみ、release しない。 */
  cached?: boolean;
  unpin?: () => void;
}

export interface ExportLayer {
  div: HTMLElement;
  blendMode: BlendMode;
  isAdjustment: boolean;
  /** 調整レイヤーのみ非 null。 */
  exportChain: ExportChain | null;
  /** browser video exportで安全にforeignObject結果を再利用できる場合のresolved signature。 */
  captureCacheKey?: string | null;
  /** browser mp4/webm専用: seek済み単純2D videoを直接canvasへ描ける場合のsource。 */
  directVideoCapture?: DirectVideoCaptureSource | null;
  /** browser mp4/webm専用: 単純2D solidを直接canvasへ描ける場合のresolved値。 */
  directSolidCapture?: DirectSolidCaptureDescriptor | null;
  /** browser mp4/webm専用: 読込済み単純2D imageを直接canvasへ描ける場合のsource。 */
  directImageCapture?: DirectImageCaptureSource | null;
  /** browser mp4/webm専用: 1回だけ画像化してGPUで変形できる文字のsource。 */
  directTextCapture?: DirectTextCaptureSource | null;
  residentLayer?: ResidentExportLayer | null;
  nestedResidentCandidate?: boolean;
}

/** §23.3d ネスト comp コンテナのメタ（renderNestedComp が export 時に付与）。 */
export interface NestedCompositeMeta {
  /** true = 子内に調整 / CSS blend（または再帰的に持つ子）があり、子を1枚へ確定する必要がある。 */
  needsComposite: boolean;
  perspective: string;
  perspectiveOrigin: string;
  width: number;
  height: number;
  /** 子 comp 背景（"transparent" or rgba(...)）。 */
  background: string;
  /** C3 warm reuse の同一性情報（renderNestedComp が export/capture 時に付与）。 */
  residentKey?: {
    owner: number;
    compId: string;
    instance: number;
    frame: number;
    mode: number;
    resource: number;
    evaluator: number;
    context: number;
    stable: boolean;
  };
}

/** export 合成のため DomRenderer / renderNestedComp が DOM 要素に付与するメタ。 */
export interface ExportTaggedElement extends HTMLElement {
  __exportLayer?: ExportLayer;
  __nestedComposite?: NestedCompositeMeta;
}

/** getExportLayers / hasAdjustmentLayers / hasCssBlendLayers / hasNestedComposite を備えた最小レンダラ面。 */
export interface ExportCompositeSource {
  getRoot(): HTMLElement | null;
  getExportLayers(): ExportLayer[];
  hasAdjustmentLayers(): boolean;
  hasCssBlendLayers(): boolean;
  /** 現フレームに「再帰合成が必要なネスト comp」があるか（高速経路を外す判定）。 */
  hasNestedComposite(): boolean;
  /** 現フレームに threeD レイヤーがあるか（高速経路を外す判定）。 */
  hasThreeDContent(): boolean;
}

export interface ExportCompositeOptions {
  /** 非透過 browser video export 専用。dev flag に依存せず GPU compositor を優先する。 */
  enableGpuCompositor?: boolean;
  /** 非透過 video encode 専用。GPU の最終 canvas を Canvas2D へ複製せず返す。 */
  directGpuSurface?: boolean;
  /** effect無し2D solid/textの直近foreignObject captureを再利用する。 */
  cacheStaticLayerCaptures?: boolean;
  /** seek済み単純2D videoをforeignObject/JPEGを介さず直接captureする。 */
  directVideoCaptures?: boolean;
  /** 単純2D solidをforeignObjectを介さず直接captureする。 */
  directSolidCaptures?: boolean;
  /** 読込済み単純2D imageをforeignObjectを介さず直接captureする。 */
  directImageCaptures?: boolean;
  /** 文字を保持textureからGPUで描く（WebGL2合成のフレームだけ）。 */
  directTextCaptures?: boolean;
  /**
   * #78 Phase 1: root 一括 / per-layer capture に HTML-in-Canvas（drawElementImage）を使う。
   * 既定 true（対応ブラウザでのみ実際に使われ、失敗時は foreignObject へ fallback）。
   */
  nativeCapture?: boolean;
}

// key は capture method を含む（native と foreignObject の結果を取り違えない）。
const staticLayerCaptureCache = new WeakMap<HTMLElement, {
  key: string;
  capture: Promise<HTMLCanvasElement>;
}>();

/** native capture を試すべきか（API 有無だけの同期判定。実機 probe は captureElementNative 内）。 */
function wantsNativeCapture(options: ExportCompositeOptions): boolean {
  return options.nativeCapture !== false && isNativeCaptureEnabled() && hasNativeCaptureApi();
}

function scaleCanvas(src: HTMLCanvasElement, w: number, h: number): HTMLCanvasElement {
  if (src.width === w && src.height === h) return src;
  const scaled = makeCanvas(w, h);
  scaled.getContext("2d")!.drawImage(src, 0, 0, w, h);
  return scaled;
}

/**
 * per-layer capture（nested composite を含まないレイヤだけ）を native で試し、失敗なら従来の
 * captureLayerNode（foreignObject）へ戻す。返り値の method はキャッシュ判定に使う。
 */
async function captureLayerPreferNative(
  layerDiv: HTMLElement,
  perspective: string,
  perspectiveOrigin: string,
  nw: number,
  nh: number,
  native: boolean,
): Promise<{ canvas: HTMLCanvasElement; method: CaptureMethod }> {
  // nested composite は Phase 1 では移行しない（live DOM 置換による flicker を再導入しない）。
  if (native && outermostComposites(layerDiv).length === 0) {
    const r = await captureElementNative(layerDiv, {
      nw, nh, bg: "transparent", perspective, perspectiveOrigin, kind: "layer",
    });
    if (r.ok) return { canvas: r.canvas, method: "native" };
  }
  return {
    canvas: await captureLayerNode(layerDiv, perspective, perspectiveOrigin, nw, nh),
    method: "foreignObject",
  };
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** cloned レイヤを perspective ラッパ + foreignObject SVG 経由で 1 枚 canvas にラスタ化する。 */
async function rasterizeClonedLayer(
  cloned: HTMLElement,
  perspective: string,
  perspectiveOrigin: string,
  nw: number,
  nh: number,
): Promise<HTMLCanvasElement> {
  const inner = new XMLSerializer().serializeToString(cloned);
  const content = perspective
    ? `<div xmlns="${XHTML}" style="position:absolute;top:0;left:0;width:${nw}px;height:${nh}px;`
      + `perspective:${perspective};perspective-origin:${perspectiveOrigin}">${inner}</div>`
    : inner;
  const svgStr = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${nw}" height="${nh}">`,
    `<foreignObject x="0" y="0" width="${nw}" height="${nh}">`,
    content,
    `</foreignObject>`,
    `</svg>`,
  ].join("");
  const img = new Image();
  img.src = svgToDataUrl(svgStr);
  await new Promise<void>((res, rej) => {
    img.onload = () => res();
    img.onerror = () => rej(new Error("export layer rasterization failed"));
  });
  const canvas = makeCanvas(nw, nh);
  canvas.getContext("2d")!.drawImage(img, 0, 0);
  return canvas;
}

/**
 * レイヤ div を root と同じ perspective context のラッパに入れて 1 枚 capture する（transparent 背景）。
 * `perspective` が空（カメラ無し）ならラッパ無しで素の capture。3D 層は perspective で射影され、
 * 2D 層（z=0 transform）は無影響。canvas ビットマップは live の layer div から inline（クローンは空のため）。
 */
export async function captureLayerWithPerspective(
  layerDiv: HTMLElement,
  perspective: string,
  perspectiveOrigin: string,
  nw: number,
  nh: number,
): Promise<HTMLCanvasElement> {
  let cloned = flattenShadow(layerDiv) as HTMLElement;
  if (layerDiv instanceof HTMLVideoElement || layerDiv instanceof HTMLCanvasElement) {
    // 静止画に差し替えるには親が要る。
    const holder = document.createElement("div");
    holder.appendChild(cloned);
    cloned = holder;
  }
  cloned.setAttribute("xmlns", XHTML);
  await inlineExportMedia(cloned, layerDiv);
  // §5.4f: トラックマットは fillHost 内の destination-in/out（マット子を含む）。
  // クローンにマット子が入っていれば isolation 内 blend が foreignObject で焼ける。
  return rasterizeClonedLayer(cloned, perspective, perspectiveOrigin, nw, nh);
}

/** root 直下から見て「他の composite コンテナに含まれない」最外殻の composite コンテナだけを返す。 */
function outermostComposites(root: HTMLElement): ExportTaggedElement[] {
  const all = [...root.querySelectorAll(`[${NESTED_COMPOSITE_ATTR}="1"]`)] as ExportTaggedElement[];
  return all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
}

/** ネスト comp コンテナ直下の __exportLayer 子を z 昇順で返す。 */
function readContainerLayers(container: HTMLElement): ExportLayer[] {
  const layers: { layer: ExportLayer; z: number }[] = [];
  for (const child of [...container.children] as HTMLElement[]) {
    const meta = (child as ExportTaggedElement).__exportLayer;
    if (!meta) continue;
    layers.push({ layer: meta, z: Number(child.style.zIndex) || 0 });
  }
  layers.sort((a, b) => a.z - b.z);
  return layers.map((l) => l.layer);
}

/**
 * §23.3d / §27.4.1 軸1 — ネスト comp コンテナを子 comp 自身の座標系で1枚へ確定する（再帰）。
 * 子内の調整は背面 master へ焼かれ、子レイヤの blend / 深い子 comp も解決される。
 */
async function compositeContainer(
  container: HTMLElement,
  meta: NestedCompositeMeta,
): Promise<HTMLCanvasElement> {
  const nw = Math.max(1, Math.round(meta.width));
  const nh = Math.max(1, Math.round(meta.height));
  const compositor = new Canvas2DCompositor(nw, nh, meta.background);
  for (const layer of readContainerLayers(container)) {
    if (layer.isAdjustment) {
      if (layer.exportChain) await compositor.applyAdjustment(layer.exportChain, nw, nh);
      continue;
    }
    const sub = await captureLayerNode(layer.div, meta.perspective, meta.perspectiveOrigin, nw, nh);
    compositor.drawLayer(sub, layer.blendMode);
  }
  return compositor.finish();
}

/** C3: only plain translated hosts whose single child requires recursive composition. */
function nestedPlacement(layer: ExportLayer): {container: HTMLElement; meta: NestedCompositeMeta; x:number; y:number} | null {
  const div = layer.div;
  if (!layer.nestedResidentCandidate || layer.isAdjustment || layer.blendMode !== "normal"
    || div.children.length !== 1 || div.style.filter || div.style.backdropFilter
    || Number(div.style.opacity || "1") !== 1 || div.style.visibility === "hidden" || div.style.display === "none") return null;
  const container = div.firstElementChild as ExportTaggedElement;
  const meta = container.__nestedComposite;
  // Legacy clone re-paints the container background underneath its baked image. Partial alpha is not equivalent.
  if (!meta?.needsComposite || (meta.background !== "transparent" && !/^rgba\([^,]+,[^,]+,[^,]+,1\)$/.test(meta.background))
    || !Number.isSafeInteger(meta.width) || !Number.isSafeInteger(meta.height)
    || meta.width <= 0 || meta.height <= 0 || container.style.transform || container.style.filter
    || container.style.visibility === "hidden" || container.style.display === "none"
    || !["","0px"].includes(container.style.left) || !["","0px"].includes(container.style.top)) return null;
  try {
    const m = new DOMMatrixReadOnly(div.style.transform || undefined);
    if (m.m11!==1 || m.m12!==0 || m.m13!==0 || m.m14!==0 || m.m21!==0 || m.m22!==1 || m.m23!==0 || m.m24!==0
      || m.m31!==0 || m.m32!==0 || m.m33!==1 || m.m34!==0 || m.m43!==0 || m.m44!==1
      || !Number.isSafeInteger(m.m41) || !Number.isSafeInteger(m.m42)) return null;
    return {container,meta,x:m.m41,y:m.m42};
  } catch { return null; }
}

function nestedResidentEnabled(): boolean {
  const g = globalThis as {__mafterResidentNested?: unknown; __mafterResidentExport?: unknown};
  return g.__mafterResidentNested === true && g.__mafterResidentExport === true && !isWebGpuCompositorEnabled();
}

/** C3 warm cache: フレーム終了時の後始末。cache 所有 lease は unpin だけ、frame-local lease は release。 */
function releaseNestedHandle(handle: ResidentExportLayer): void {
  try { handle.unpin?.(); } finally { if (!handle.cached) handle.lease.release(); }
}

/** C3 warm reuse の key。安定と証明できない子 DOM には null。 */
function nestedWarmParts(meta: NestedCompositeMeta): NestedResidentWarmParts | null {
  const key = meta.residentKey;
  if (!isNestedResidentWarmEnabled() || !key?.stable) return null;
  return {
    owner: key.owner, compId: key.compId, instance: key.instance, frame: key.frame,
    mode: key.mode, resource: key.resource, evaluator: key.evaluator, context: key.context,
    width: meta.width, height: meta.height, background: meta.background, perspective: meta.perspective,
  };
}

async function prepareNestedResident(layer: ExportLayer, nw:number, nh:number): Promise<ResidentExportLayer | null> {
  const placement = nestedPlacement(layer);
  if (!placement || !canUseWebGl2Compositor()) return null;
  const {container,meta,x,y} = placement;
  const warmParts = nestedWarmParts(meta);
  if (warmParts) {
    nestedResidentWarmCache.pruneInactive(isResidentLeaseActive);
    let token = nestedResidentWarmCache.get(warmParts);
    if (token && !isResidentLeaseActive(token.lease)) {
      // context loss / release で texture が消えた entry は使わず作り直す。
      nestedResidentWarmCache.invalidateKey(warmParts);
      token = null;
    }
    if (token) {
      const stats = (globalThis as {__mafterResidentNestedStats?: {prepared:number; reused?:number}}).__mafterResidentNestedStats;
      if (stats) stats.reused = (stats.reused ?? 0) + 1;
      return {...token, x,y,matrix:[1,0,0,0,0,1,0,0,0,0,1,0,x,y,0,1],opacity:1,compWidth:nw,compHeight:nh,cached:true};
    }
  }
  if (meta.width*meta.height*4 > retainedTextureBudget.limit-retainedTextureBudget.bytes) return null;
  const layers = readContainerLayers(container);
  // No partial conversion for an unsupported adjustment in this child.
  if (layers.some(l => l.isAdjustment && (!l.exportChain || !isGpuAdjustmentChain(l.exportChain)
    || hasFilterEffects(l.exportChain) || l.exportChain.rasterChain.some(e => e.effect.type !== "mosaic"
      || Math.round(Number(e.effect.props["blockSize"] ?? 16)) > 32)))) return null;
  const ops: GpuOp[] = [];
  const leases: ResidentExportLayer[] = [];
  let acquired = false;
  try {
    // Capture in child coordinates before acquiring the compositor; recurse bottom-up.
    for (const l of layers) {
      if (l.isAdjustment) {
        ops.push({kind:"adjust",chain:l.exportChain!});
        continue;
      }
      const resident = await prepareNestedResident(l,meta.width,meta.height);
      if (resident) {
        leases.push(resident);
        ops.push({kind:"draw",resident,blendMode:"normal",replay:()=>replayResidentLayer(resident,meta.width,meta.height)});
      } else {
        ops.push({kind:"draw",canvas:await captureLayerNode(l.div,meta.perspective,meta.perspectiveOrigin,meta.width,meta.height),blendMode:l.blendMode});
      }
    }
    if (!canUseWebGl2Compositor()) return null;
    const gl = new WebGl2Compositor(meta.width,meta.height,meta.background,false);
    acquired = true;
    const mixed = ops.some(o => o.kind === "adjust" || o.blendMode !== "normal");
    for (const o of ops) {
      if (o.kind === "adjust") await gl.applyAdjustment(o.chain,meta.width,meta.height);
      else if (o.resident && drawResidentExport(gl,o.resident,mixed)) continue;
      else if (mixed) gl.drawLayerBlend(opCanvas(o),o.blendMode);
      else gl.drawLayer(opCanvas(o),"normal");
    }
    const result = gl.finishResident();
    acquired = false;
    if (!result) return null;
    const stats = (globalThis as {__mafterResidentNestedStats?: {prepared:number; reused?:number}}).__mafterResidentNestedStats;
    if (stats) stats.prepared++;
    const base: ResidentExportLayer = {...result, x,y,matrix:[1,0,0,0,0,1,0,0,0,0,1,0,x,y,0,1],opacity:1,compWidth:nw,compHeight:nh};
    if (!warmParts) return base;
    // texture + snapshot の論理 byte で cache 上限を締める。収まらなければ従来どおり即 release。
    const token = nestedResidentWarmCache.put(warmParts, result, meta.width*meta.height*4*2);
    return token ? {...base, lease: token.lease, snapshot: token.snapshot, cached: true, unpin: token.unpin} : base;
  } catch {
    if (acquired) WebGl2Compositor.releaseLock();
    return null;
  } finally {
    for (const handle of leases) releaseNestedHandle(handle);
  }
}

/**
 * 通常レイヤを capture する。レイヤ subtree に「再帰合成が必要なネスト comp」があれば、
 * そのコンテナを子座標系で先に確定 → クローン側でコンテナ中身を確定画像 <img> に差し替えてから
 * capture する（live DOM 非破壊・ステートレス）。無ければ従来の perspective capture。
 */
export async function captureLayerNode(
  layerDiv: HTMLElement,
  perspective: string,
  perspectiveOrigin: string,
  nw: number,
  nh: number,
): Promise<HTMLCanvasElement> {
  const liveComposites = outermostComposites(layerDiv);
  if (liveComposites.length === 0) {
    return captureLayerWithPerspective(layerDiv, perspective, perspectiveOrigin, nw, nh);
  }

  const cloned = flattenShadow(layerDiv) as HTMLElement;
  cloned.setAttribute("xmlns", XHTML);
  // 先に live canvas を inline（クローンと live は同一構造なので index 整合）。差し替えは後。
  await inlineExportMedia(cloned, layerDiv);

  // live ↔ clone の composite コンテナを document order で対応付け（同一構造なので index 一致）。
  const liveAll = [...layerDiv.querySelectorAll(`[${NESTED_COMPOSITE_ATTR}="1"]`)] as ExportTaggedElement[];
  const cloneAll = [...cloned.querySelectorAll(`[${NESTED_COMPOSITE_ATTR}="1"]`)] as HTMLElement[];
  for (let i = 0; i < liveAll.length; i++) {
    const lc = liveAll[i]!;
    if (!liveComposites.includes(lc)) continue; // 最外殻のみ（内側は compositeContainer の再帰で解決）
    const cmeta = lc.__nestedComposite;
    const cloneContainer = cloneAll[i];
    if (!cmeta || !cloneContainer) continue;
    const sub = await compositeContainer(lc, cmeta);
    const img = document.createElement("img");
    img.setAttribute("src", sub.toDataURL("image/png"));
    img.setAttribute("width", String(Math.max(1, Math.round(cmeta.width))));
    img.setAttribute("height", String(Math.max(1, Math.round(cmeta.height))));
    img.setAttribute("style", "position:absolute;top:0;left:0;width:100%;height:100%;object-fit:fill");
    cloneContainer.replaceChildren(img);
  }

  return rasterizeClonedLayer(cloned, perspective, perspectiveOrigin, nw, nh);
}

function captureDirectVideoLayer(
  source: DirectVideoCaptureSource,
  nw: number,
  nh: number,
): HTMLCanvasElement | null {
  const { video, worldTransform: m } = source;
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  const styleWidth = Number.parseFloat(video.style.width);
  const styleHeight = Number.parseFloat(video.style.height);
  const boxWidth = video.clientWidth || (Number.isFinite(styleWidth) ? styleWidth : video.videoWidth);
  const boxHeight = video.clientHeight || (Number.isFinite(styleHeight) ? styleHeight : video.videoHeight);
  const rect = videoDrawRect(video.videoWidth, video.videoHeight, boxWidth, boxHeight, source.fit);
  if (!rect) return null;

  const canvas = makeCanvas(nw, nh);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.globalAlpha = source.opacity;
  ctx.setTransform(m[0], m[1], m[4], m[5], m[12], m[13]);
  try {
    ctx.drawImage(video, rect.sx, rect.sy, rect.sw, rect.sh, rect.dx, rect.dy, rect.dw, rect.dh);
  } catch {
    return null;
  }
  const g = globalThis as { __mafterDirectVideoCaptureFrames?: number };
  g.__mafterDirectVideoCaptureFrames = (g.__mafterDirectVideoCaptureFrames ?? 0) + 1;
  return canvas;
}

function captureDirectSolidLayer(
  source: DirectSolidCaptureDescriptor,
  nw: number,
  nh: number,
): HTMLCanvasElement | null {
  const canvas = makeCanvas(nw, nh);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const m = source.worldTransform;
  ctx.globalAlpha = source.opacity;
  ctx.setTransform(m[0], m[1], m[4], m[5], m[12], m[13]);
  ctx.fillStyle = rgbaCss(source.color);
  ctx.fillRect(0, 0, source.size.x, source.size.y);
  const g = globalThis as { __mafterDirectSolidCaptureFrames?: number };
  g.__mafterDirectSolidCaptureFrames = (g.__mafterDirectSolidCaptureFrames ?? 0) + 1;
  return canvas;
}

function directImageBox(image: HTMLImageElement): { width: number; height: number } {
  const styleWidth = Number.parseFloat(image.style.width);
  const styleHeight = Number.parseFloat(image.style.height);
  return {
    width: image.clientWidth || (Number.isFinite(styleWidth) ? styleWidth : image.naturalWidth),
    height: image.clientHeight || (Number.isFinite(styleHeight) ? styleHeight : image.naturalHeight),
  };
}

/** 素材 + 座標で GPU に渡せるレイヤなら op を返す（normal の単純 2D image / solid のみ）。 */
function quadOp(
  layer: ExportLayer,
  nw: number,
  nh: number,
  useDirectSolid: boolean,
  useDirectImage: boolean,
): Extract<GpuOp, { kind: "draw" }> | null {
  if (layer.isAdjustment || layer.blendMode !== "normal" || !isGpuQuadsEnabled()) return null;
  const { directSolidCapture: solid, directImageCapture: image } = layer;
  if (useDirectSolid && solid) {
    const quad = solidQuad(solid, nw, nh);
    return quad && { kind: "draw", quad, replay: () => captureDirectSolidLayer(solid, nw, nh), blendMode: "normal" };
  }
  if (useDirectImage && image) {
    const box = directImageBox(image.image);
    const quad = imageQuad(image, box.width, box.height, nw, nh);
    return quad && { kind: "draw", quad, replay: () => captureDirectImageLayer(image, nw, nh), blendMode: "normal" };
  }
  return null;
}

interface TextRaster { rect: TextRect; canvas: HTMLCanvasElement }

// レイヤごとに直近 2 枚（倍率が段の境目を行き来しても描き直さない）。key は見た目と倍率だけなので、動くだけの文字も描き直さない。
const textRasterCache = new WeakMap<HTMLElement, { key: string; raster: Promise<TextRaster | null> }[]>();

/** 計測用: 文字を画像化した回数。 */
function recordTextRaster(): void {
  const g = globalThis as { __mafterGpuTextRasters?: number };
  g.__mafterGpuTextRasters = (g.__mafterGpuTextRasters ?? 0) + 1;
}

/** 縁の 1px に何か描かれていれば、余白が足りず字が切れている。 */
function touchesBorder(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d")!;
  const { width: w, height: h } = canvas;
  return ([[0, 0, w, 1], [0, h - 1, w, 1], [0, 0, 1, h], [w - 1, 0, 1, h]] as const)
    .some(([x, y, rw, rh]) => ctx.getImageData(x, y, rw, rh).data.some((v, i) => i % 4 === 3 && v > 0));
}

function textRect(element: HTMLElement, pad: number): TextRect {
  const px = (v: string): number => Number.parseFloat(v) || 0;
  const { left, top, width, height } = element.style;
  // 原点を整数にして、字の位置が画像化のときにだけ丸められるのを防ぐ。
  const x = Math.floor(px(left) - pad), y = Math.floor(px(top) - pad);
  return { x, y, w: Math.ceil(px(left) + px(width) + pad) - x, h: Math.ceil(px(top) + px(height) + pad) - y };
}

async function rasterizeText(element: HTMLElement, rect: TextRect, scale: number, native: boolean): Promise<TextRaster | null> {
  const w = Math.max(1, Math.ceil(rect.w * scale));
  const h = Math.max(1, Math.ceil(rect.h * scale));
  const holder = document.createElement("div");
  holder.style.cssText = `position:absolute;left:0;top:0;transform-origin:0 0;`
    + `transform:scale(${scale}) translate(${-rect.x}px,${-rect.y}px)`;
  holder.appendChild(element.cloneNode(true));
  const { canvas } = await captureLayerPreferNative(holder, "", "50% 50%", w, h, native);
  if (touchesBorder(canvas)) return null;
  return { rect: { ...rect, w: w / scale, h: h / scale }, canvas };
}

/**
 * 文字レイヤの GPU 描画を準備する。`null` = 対象外（従来経路）、`"hidden"` = 画面に出ない。
 * 画像化は同期で始めるので、同じ task の他レイヤと 1 回の描画更新にまとまる。
 */
function prepareText(
  source: DirectTextCaptureSource,
  perspective: string,
  nw: number,
  nh: number,
  native: boolean,
): Promise<GpuTextQuad | null> | "hidden" | null {
  if (!(source.opacity > 0)) return "hidden";
  const { element } = source;
  let matrix: number[];
  try {
    matrix = [...new DOMMatrix(source.transform || undefined).toFloat64Array()];
  } catch {
    return null;
  }
  const depth = perspective ? Number.parseFloat(perspective) : null;
  // 字の実寸は箱からはみ出しうる（飾り文字・縁取り）。足りなければ rasterizeText が検出する。
  const rect = textRect(element, 0.5 * (Number.parseFloat(element.style.height) || 0) + 8);
  const placement = textPlacement(matrix, depth, rect, nw, nh);
  if (!placement) return null;
  if (!placement.bounds) return "hidden";
  const scale = textRasterScale(placement.scale, rect);
  if (scale === null) return null;

  const key = `${scale}|${source.contentKey}`;
  const recent = textRasterCache.get(element) ?? [];
  let entry = recent.find((r) => r.key === key);
  if (!entry) {
    recordTextRaster();
    entry = { key, raster: rasterizeText(element, rect, scale, native).catch(() => null) };
  }
  textRasterCache.set(element, [entry, ...recent.filter((r) => r !== entry)].slice(0, 2));
  return entry.raster.then((raster) => {
    if (!raster) return null;
    // 画像は整数 px に切り上げているので、その実寸で置き直す。
    const exact = textPlacement(matrix, depth, raster.rect, nw, nh);
    const inverse = exact?.bounds ? textInverse(exact.forward, raster.rect) : null;
    if (!exact?.bounds || !inverse) return null;
    return { canvas: raster.canvas, inverse, bounds: exact.bounds, opacity: Math.min(1, source.opacity) };
  });
}

function captureDirectImageLayer(
  source: DirectImageCaptureSource,
  nw: number,
  nh: number,
): HTMLCanvasElement | null {
  const { image, worldTransform: m } = source;
  if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return null;
  const box = directImageBox(image);
  const rect = videoDrawRect(image.naturalWidth, image.naturalHeight, box.width, box.height, source.fit);
  if (!rect) return null;

  const canvas = makeCanvas(nw, nh);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.globalAlpha = source.opacity;
  ctx.setTransform(m[0], m[1], m[4], m[5], m[12], m[13]);
  try {
    ctx.drawImage(image, rect.sx, rect.sy, rect.sw, rect.sh, rect.dx, rect.dy, rect.dw, rect.dh);
  } catch {
    return null;
  }
  const g = globalThis as { __mafterDirectImageCaptureFrames?: number };
  g.__mafterDirectImageCaptureFrames = (g.__mafterDirectImageCaptureFrames ?? 0) + 1;
  return canvas;
}

async function captureLayerNodeWithCache(
  layer: ExportLayer,
  perspective: string,
  perspectiveOrigin: string,
  nw: number,
  nh: number,
  cacheEnabled: boolean,
  directVideoEnabled: boolean,
  directSolidEnabled: boolean,
  directImageEnabled: boolean,
  nativeEnabled: boolean,
): Promise<HTMLCanvasElement> {
  if (directVideoEnabled && layer.directVideoCapture) {
    const direct = captureDirectVideoLayer(layer.directVideoCapture, nw, nh);
    if (direct) return direct;
  }
  const preferred: CaptureMethod = nativeEnabled ? "native" : "foreignObject";
  const cacheKey = cacheEnabled && layer.captureCacheKey
    ? `${preferred}|${nw}x${nh}|${perspective}|${perspectiveOrigin}|${layer.captureCacheKey}`
    : null;
  if (cacheKey) {
    const cached = staticLayerCaptureCache.get(layer.div);
    if (cached?.key === cacheKey) return cached.capture;
  }
  if (directSolidEnabled && layer.directSolidCapture) {
    const direct = captureDirectSolidLayer(layer.directSolidCapture, nw, nh);
    if (direct) {
      if (cacheKey) staticLayerCaptureCache.set(layer.div, { key: cacheKey, capture: Promise.resolve(direct) });
      return direct;
    }
  }
  if (directImageEnabled && layer.directImageCapture) {
    const direct = captureDirectImageLayer(layer.directImageCapture, nw, nh);
    if (direct) {
      if (cacheKey) staticLayerCaptureCache.set(layer.div, { key: cacheKey, capture: Promise.resolve(direct) });
      return direct;
    }
  }
  if (!cacheKey) {
    return (await captureLayerPreferNative(layer.div, perspective, perspectiveOrigin, nw, nh, nativeEnabled)).canvas;
  }

  const attempt = captureLayerPreferNative(layer.div, perspective, perspectiveOrigin, nw, nh, nativeEnabled);
  const capture = attempt.then((r) => r.canvas);
  staticLayerCaptureCache.set(layer.div, { key: cacheKey, capture });
  try {
    const r = await attempt;
    // native 優先 key に foreignObject の fallback 結果を残さない（次フレームで native を再試行する）。
    if (r.method !== preferred && staticLayerCaptureCache.get(layer.div)?.capture === capture) {
      staticLayerCaptureCache.delete(layer.div);
    }
    return r.canvas;
  } catch (error) {
    if (staticLayerCaptureCache.get(layer.div)?.capture === capture) {
      staticLayerCaptureCache.delete(layer.div);
    }
    throw error;
  }
}

/**
 * 1 フレームを comp ネイティブ解像度 (nw×nh) で合成し、必要なら (w×h) へスケールした canvas を返す。
 *
 * - 調整レイヤーも CSS blend も「再帰合成が必要なネスト comp」も無ければ単一ショット root capture
 *   （最速・3D 深度 / perspective 完全保持）。
 * - それ以外は z 昇順に各レイヤを perspective ラッパ付きで個別 capture → master へ blend 合成、
 *   調整レイヤー到達点で master（= 確定背面）に effect chain を適用。ネスト comp 内の調整は
 *   captureLayerNode が子座標系で再帰的に確定する。live DOM 非破壊・ステートレス。
 */
export async function compositeExportFrame(
  src: ExportCompositeSource,
  nw: number,
  nh: number,
  w: number,
  h: number,
  bg: string,
  options: ExportCompositeOptions = {},
): Promise<HTMLCanvasElement> {
  const root = src.getRoot();
  if (!root) throw new Error("compositeExportFrame: no root");
  const layers = src.getExportLayers();
  const useDirectVideo = options.directVideoCaptures === true
    && layers.some((layer) => layer.directVideoCapture != null);
  const useDirectSolid = options.directSolidCaptures === true
    && layers.some((layer) => layer.directSolidCapture != null);
  const useDirectImage = options.directImageCaptures === true
    && layers.some((layer) => layer.directImageCapture != null);
  const wantsText = options.directTextCaptures === true
    && options.enableGpuCompositor === true
    && layers.some((layer) => layer.directTextCapture != null && layer.blendMode === "normal")
    && !isWebGpuCompositorEnabled() // WebGPU backend は文字の pass を持たない。
    && canUseGpuText();
  // root 一括で済むフレームは、全レイヤが写し取り無しで描けるときだけ個別合成に切り替える。
  const allLayersOnGpu = wantsText && layers.every((layer) => (
    layer.directTextCapture
    || (useDirectVideo && layer.directVideoCapture)
    || (useDirectSolid && layer.directSolidCapture)
    || (useDirectImage && layer.directImageCapture)
  ));

  // C2a: never bridge a GL lease to WebGPU. Only opt-in native-size 2D integer placements.
  const residentOps = layers.some(l => l.residentLayer != null) && !isWebGpuCompositorEnabled()
    && (options.enableGpuCompositor === true || isGpuCompositorEnabled())
    && layers.every(l => !l.isAdjustment || (l.exportChain != null && isGpuAdjustmentChain(l.exportChain)))
    && canUseWebGl2Compositor()
    ? layers.map(l => l.residentLayer && l.blendMode === "normal" && l.residentLayer.compWidth === nw
      && l.residentLayer.compHeight === nh && w === nw && h === nh ? l.residentLayer : null)
    : null;
  const wantsResident = residentOps?.some(Boolean) === true;

  // 高速経路: 調整 / blend / 再帰合成 / threeD が無いフレームは root を 1 枚 capture。
  // threeD は per-layer perspective capture が必要（root 一括 foreignObject は 3D を潰す）。
  if (
    !src.hasAdjustmentLayers()
    && !src.hasCssBlendLayers()
    && !src.hasNestedComposite()
    && !src.hasThreeDContent()
    && !useDirectVideo
    && !useDirectSolid
    && !useDirectImage
    && !allLayersOnGpu
    && !wantsResident
  ) {
    if (wantsNativeCapture(options)) {
      const r = await captureElementNative(root, { nw, nh, bg, kind: "root" });
      if (r.ok) return scaleCanvas(r.canvas, w, h);
    }
    return captureElementToCanvas(root, nw, nh, bg, w, h);
  }

  const perspective = root.style.perspective;
  const perspectiveOrigin = root.style.perspectiveOrigin || "50% 50%";
  // §Phase 2/3a/4 GPU 経路（flag ON かつ WebGL2 対応時のみ）:
  //   - normal blend: fixed-function 高速パス（Phase 2）
  //   - 非 normal 15 blend: ping-pong shader パス（Phase 3a）
  //   - adjustment: chain の全 effect に GPU pass がある（isGpuAdjustmentChain）フレームのみ GPU。
  //     それ以外の adjustment は丸ごと Canvas2D（CPU bridge）。
  // GPU 対象フレームは capture を先に集めてから合成するので、GL 失敗時は同じ capture/op 列で Canvas2D へ
  // 無コスト fallback できる（再 capture 不要）。matte は capture 段で焼込済（責務外）。
  //   - #78 Phase 2: `__mafterWebGpuCompositor` ON かつ WebGPU 準備済みなら WebGL2 の代わりに WebGPU を先に
  //     試す（同じ eligibility・同じ合成式）。失敗時は同じ capture 列で WebGL2 → Canvas2D。
  const gpuEnabled = options.enableGpuCompositor === true || isGpuCompositorEnabled();
  const gpuWanted = gpuEnabled && layers.every(l => !l.isAdjustment || (l.exportChain != null && isGpuAdjustmentChain(l.exportChain)));
  const wgWanted = gpuEnabled && layers.every(l => !l.isAdjustment || (l.exportChain != null && isGpuAdjustmentChain(l.exportChain, "webgpu")));
  const useWebGpu = wgWanted && isWebGpuCompositorEnabled() && await ensureWebGpuCompositor();
  const gpuEligible = useWebGpu || (gpuWanted && canUseWebGl2Compositor());

  const nestedCandidates = gpuEligible && !useWebGpu && w === nw && h === nh && nestedResidentEnabled()
    ? layers.map(l => nestedPlacement(l) !== null) : null;
  const nativeEnabled = wantsNativeCapture(options);
  const captureLayer = (layer: ExportLayer) => captureLayerNodeWithCache(
    layer,
    perspective,
    perspectiveOrigin,
    nw,
    nh,
    options.cacheStaticLayerCaptures === true,
    useDirectVideo,
    useDirectSolid,
    useDirectImage,
    nativeEnabled,
  );
  // #78 Phase 2: WebGPU 合成 + native capture 時は、canvas を介さず描画済み drawable 要素を
  // drawElementImageToTexture で直接 texture へ送る（wantsElementSource が真の層だけ）。
  const sorterFrame=useWebGpu&&layers.some(l=>l.isAdjustment&&l.exportChain?.rasterChain.some(e=>e.effect.type==="pixelSorter"));
  const directElementInput = useWebGpu && !sorterFrame && nativeEnabled && isWebGpuDirectInputEnabled() && hasDrawElementImageToTexture();
  const quadOps = gpuEligible && !sorterFrame
    ? layers.map((layer) => quadOp(layer, nw, nh, useDirectSolid, useDirectImage))
    : null;
  const texts = layers.map((layer,index) => (
    gpuEligible && !sorterFrame && !residentOps?.[index] && wantsText && layer.directTextCapture && layer.blendMode === "normal"
      ? prepareText(layer.directTextCapture, perspective, nw, nh, nativeEnabled)
      : null));
  // native 時は全レイヤの capture を同じ task で開始する。clone の接続が 1 回の rendering update に
  // 揃うため、paint 待ちがレイヤ数に比例しない。合成順は下の z 昇順ループで従来どおり。
  // 直接入力時は GPU 分岐側が element source と canvas capture を同じ task でまとめて開始する。
  const preCaptured = nativeEnabled && !directElementInput
    ? layers.map((layer, index) => (layer.isAdjustment || nestedCandidates?.[index] || residentOps?.[index] || quadOps?.[index] || texts[index] ? null : captureLayer(layer)))
    : null;
  // 失敗した capture の unhandled rejection を防ぐ（エラーは下の await で従来どおり伝播）。
  preCaptured?.forEach((p) => p?.catch(() => undefined));
  const layerCanvas = (layer: ExportLayer, index: number): Promise<HTMLCanvasElement> =>
    preCaptured?.[index] ?? captureLayer(layer);

  let master: HTMLCanvasElement;
  if (gpuEligible) {
    // 直接入力の対象は「direct video/solid/image でも静的キャッシュ対象でもなく、nested composite を
    // 含まない」層（= Phase 1 で native canvas capture していた層）。開始は同一 task でまとめる。
    const elementSources = directElementInput
      ? layers.map((layer) => (
        !layer.isAdjustment && wantsElementSource(layer, options, useDirectVideo, useDirectSolid, useDirectImage)
          ? captureElementNativeSource(layer.div, {
            nw, nh, bg: "transparent", perspective, perspectiveOrigin, kind: "layer",
          })
          : null))
      : null;
    // 直接入力しない層の canvas capture も同じ task で開始する（1 rendering update に揃える）。
    const canvasCaptures = layers.map((layer, index) => (
      layer.isAdjustment || nestedCandidates?.[index] || residentOps?.[index] || quadOps?.[index] || texts[index] || elementSources?.[index] ? null : layerCanvas(layer, index)));
    canvasCaptures.forEach((p) => p?.catch(() => undefined));
    const ops: GpuOp[] = [];
    const nestedLeases: ResidentExportLayer[] = [];
    try {
      for (const [index, layer] of layers.entries()) {
        if (layer.isAdjustment) {
          if (layer.exportChain) ops.push({ kind: "adjust", chain: layer.exportChain });
          continue;
        }
        const nested = nestedCandidates?.[index] ? await prepareNestedResident(layer,nw,nh) : null;
        if (nested) {
          nestedLeases.push(nested);
          ops.push({kind:"draw",resident:nested,blendMode:"normal",replay:()=>replayResidentLayer(nested,nw,nh)});
          continue;
        }
        const resident = residentOps?.[index];
        if (resident) {
          ops.push({kind:"draw",resident,blendMode:"normal",replay:()=>replayResidentLayer(resident,nw,nh)});
          continue;
        }
        const quad = quadOps?.[index];
        if (quad) {
          ops.push(quad);
          continue;
        }
        const text = texts[index];
        if (text === "hidden") continue;
        if (text) {
          const ready = await text;
          ops.push(ready
            ? { kind: "draw", text: ready, recapture: () => captureLayer(layer), blendMode: "normal" }
            : { kind: "draw", canvas: await captureLayer(layer), blendMode: "normal" });
          continue;
        }
        const pending = elementSources?.[index];
        if (pending) {
          const r = await pending;
          if (r.ok) {
            ops.push({ kind: "draw", element: r.source, blendMode: layer.blendMode });
            continue;
          }
          // native が使えなかった層は従来 capture（foreignObject 含む）へ。
          ops.push({ kind: "draw", canvas: await captureLayer(layer), blendMode: layer.blendMode });
          continue;
        }
        ops.push({ kind: "draw", canvas: await (canvasCaptures[index] ?? layerCanvas(layer,index)), blendMode: layer.blendMode });
      }
      master = await compositeGpuOps(
        ops,
        nw,
        nh,
        bg,
        options.directGpuSurface === true && w === nw && h === nh,
        useWebGpu,
      );
    } finally {
      // 直接入力 source の所有権はここ（成功・fallback・例外のいずれでも DOM から外す）。
      for (const handle of nestedLeases) releaseNestedHandle(handle);
      for (const o of ops) if (o.kind === "draw") o.element?.release();
      for (const p of elementSources ?? []) void p?.then((r) => { if (r.ok) r.source.release(); });
    }
  } else {
    const compositor = new Canvas2DCompositor(nw, nh, bg);
    for (const [index, layer] of layers.entries()) {
      if (layer.isAdjustment) {
        if (layer.exportChain) await compositor.applyAdjustment(layer.exportChain, nw, nh);
        continue;
      }
      const resident = residentOps?.[index];
      const sub = resident ? replayResidentLayer(resident,nw,nh) : await layerCanvas(layer, index);
      compositor.drawLayer(sub, layer.blendMode);
    }
    master = compositor.finish();
  }

  return scaleCanvas(master, w, h);
}

/**
 * z 順の GPU 合成オペレーション（capture 済みレイヤ描画 or 調整 chain 適用）。draw は canvas か、
 * #78 Phase 2 の描画済み drawable 要素（WebGPU へ直接転送・fallback 時は同じ snapshot を canvas へ replay）。
 */
type GpuOp =
  | {
    kind: "draw";
    canvas?: HTMLCanvasElement;
    element?: NativeElementSource;
    /** 素材 + 座標（gpuQuad.ts）。使えない backend では `replay` で canvas に描く。 */
    quad?: GpuQuad;
    replay?: () => HTMLCanvasElement | null;
    /** 保持 texture で描く文字（gpuText.ts）。使えないときは `recapture` で従来どおり写し取る。 */
    text?: GpuTextQuad;
    resident?: ResidentExportLayer;
    recapture?: () => Promise<HTMLCanvasElement>;
    blendMode: BlendMode;
  }
  | { kind: "adjust"; chain: ExportChain };

/** 直接入力（element source）にしてよい層か。captureLayerNodeWithCache の優先順位を崩さない。 */
function wantsElementSource(
  layer: ExportLayer,
  options: ExportCompositeOptions,
  useDirectVideo: boolean,
  useDirectSolid: boolean,
  useDirectImage: boolean,
): boolean {
  if (useDirectVideo && layer.directVideoCapture) return false;
  if (useDirectSolid && layer.directSolidCapture) return false;
  if (useDirectImage && layer.directImageCapture) return false;
  if (options.cacheStaticLayerCaptures === true && layer.captureCacheKey) return false;
  return outermostComposites(layer.div).length === 0;
}

/** GPU で描けなかった文字を従来の写し取りで canvas にしておく。 */
async function ensureTextCanvas(o: Extract<GpuOp, { kind: "draw" }>): Promise<void> {
  if (o.text && !o.canvas && o.recapture) o.canvas = await o.recapture();
}

function replayResidentLayer(layer: ResidentExportLayer, nw: number, nh: number): HTMLCanvasElement {
  const g = globalThis as { __mafterResidentExportStats?: {draws:number;replays:number} };
  if (g.__mafterResidentExportStats) g.__mafterResidentExportStats.replays++;
  const canvas=document.createElement("canvas");
  canvas.width=nw; canvas.height=nh;
  const ctx=canvas.getContext("2d")!;
  const m=layer.matrix;
  ctx.setTransform(m[0],m[1],m[4],m[5],m[12],m[13]);
  ctx.globalAlpha=layer.opacity;
  ctx.drawImage(layer.snapshot,0,0);
  return canvas;
}

function drawResidentExport(gl: WebGl2Compositor, layer: ResidentExportLayer, mixed: boolean): boolean {
  const m=layer.matrix;
  const simple=m[0]===1 && m[1]===0 && m[4]===0 && m[5]===1 && Number.isSafeInteger(layer.x) && Number.isSafeInteger(layer.y) && layer.opacity===1;
  const ok=simple ? gl.drawResidentLayerAt(layer.lease,layer.x,layer.y,mixed) : gl.drawResidentLayerQuad(layer.lease,m,layer.opacity,mixed);
  const g=globalThis as { __mafterResidentExportStats?: {draws:number;replays:number} };
  if(ok && g.__mafterResidentExportStats) g.__mafterResidentExportStats.draws++;
  return ok;
}

/** GPU op の canvas（element source なら同じ snapshot を replay して canvas 化・1 回だけ）。 */
function opCanvas(o: Extract<GpuOp, { kind: "draw" }>): HTMLCanvasElement {
  if (o.canvas) return o.canvas;
  const c = o.replay?.() ?? o.element?.toCanvas() ?? null;
  if (!c) throw new Error("compositeGpuOps: element source could not be replayed");
  o.canvas = c;
  return c;
}

/**
 * adjustment の effect chain が GPU で実行可能か（§7 案A・chain 単位で全落ち or 全 GPU）。
 * raster effect は mosaic、CSS/SVG filter は gpuFilters.ts の対応分だけ。何も掛からない chain
 * （blur の keyframe が 0 の区間など）は素通しなので true。
 */
function isGpuAdjustmentChain(chain: ExportChain, backend: "webgl2"|"webgpu" = "webgl2"): boolean {
  if (!gpuAdjustmentCapability(chain,backend).ok) return false;
  // Sorting is discontinuous: tiny upstream RGB differences can change run ordering.
  if (backend==="webgpu" && chain.rasterChain.some(e=>e.effect.type==="pixelSorter")
      && (globalThis as {__mafterWebGpuPixelSorter?:boolean}).__mafterWebGpuPixelSorter!==true) return false;
  if (!hasFilterEffects(chain)) return true;
  const effects = [...chain.preFilterEffects, ...chain.postFilterEffects];
  return canUseGpuFilters(effects);
}

function hasFilterEffects(chain: ExportChain): boolean {
  return chain.preFilterEffects.length > 0 || chain.postFilterEffects.length > 0;
}

/**
 * z 順 op 列を 1 枚へ GPU 合成する。全 op が normal draw なら Phase 2 の fixed-function 高速パス、
 * 非 normal blend / adjustment を含めば ping-pong パス（Phase 3a/4）。GL 失敗時は同じ op 列で
 * Canvas2D へ fallback する（挙動は許容差内一致・parity harness で検証）。
 */
async function compositeGpuOps(
  ops: GpuOp[],
  nw: number,
  nh: number,
  bg: string,
  directSurface: boolean,
  tryWebGpu: boolean,
): Promise<HTMLCanvasElement> {
  if (tryWebGpu && canUseWebGpuCompositor()) {
    let gpu: WebGpuCompositor | null = null;
    try {
      gpu = new WebGpuCompositor(nw, nh, bg);
      for (const o of ops) {
        if (o.kind === "adjust") {
          await gpu.applyAdjustment(o.chain, nw, nh);
        } else if (o.quad && gpu.drawQuad(o.quad)) {
          continue;
        } else if (o.canvas || o.quad || o.resident) {
          gpu.drawLayer(opCanvas(o), o.blendMode);
        } else if (o.element) {
          try {
            gpu.drawElementLayer(o.element, o.blendMode);
          } catch {
            // 直接転送できない source は同じ snapshot を canvas へ replay して転送する。
            recordWebGpuFailure("element-upload");
            gpu.drawLayer(opCanvas(o), o.blendMode);
          }
        }
      }
      await gpu.settle();
      // settle 後は同期で提示 → 複製 / VideoFrame 化（current texture の失効前・同一 task）。
      return gpu.finish(!directSurface);
    } catch {
      recordWebGpuFailure("frame-fallback");
      gpu?.abort();
    }
  }
  const hasAdjust = ops.some((o) => o.kind === "adjust");
  const allNormalDraw = !hasAdjust && ops.every((o) => o.kind === "draw" && o.blendMode === "normal");
  let acquired = false;
  try {
    if (!canUseWebGl2Compositor() || ops.some(o=>o.kind==="adjust"&&!gpuAdjustmentCapability(o.chain,"webgl2").ok)) throw new Error("WebGL2 compositor unavailable for chain");
    const gl = new WebGl2Compositor(nw, nh, bg);
    acquired = true;
    if (allNormalDraw) {
      for (const o of ops) {
        if (o.kind !== "draw" || (o.quad && gl.drawQuad(o.quad, false))) continue;
        if (o.resident && drawResidentExport(gl,o.resident,false)) continue;
        if (o.text && gl.drawText(o.text, false)) continue;
        await ensureTextCanvas(o);
        gl.drawLayer(opCanvas(o), "normal");
      }
    } else {
      for (const o of ops) {
        if (o.kind === "adjust") await gl.applyAdjustment(o.chain, nw, nh);
        else if (o.resident && drawResidentExport(gl,o.resident,true)) continue;
        else if (o.text ? !gl.drawText(o.text, true) : !o.quad || !gl.drawQuad(o.quad, true)) {
          await ensureTextCanvas(o);
          gl.drawLayerBlend(opCanvas(o), o.blendMode);
        }
      }
    }
    return gl.finish(!directSurface);
  } catch {
    // ほかのフレームが使っている最中なら、その lock は外さない。
    if (acquired) WebGl2Compositor.releaseLock();
    const cpu = new Canvas2DCompositor(nw, nh, bg);
    for (const o of ops) {
      if (o.kind === "draw") {
        await ensureTextCanvas(o);
        cpu.drawLayer(opCanvas(o), o.blendMode);
      } else await cpu.applyAdjustment(o.chain, nw, nh);
    }
    return cpu.finish();
  }
}
