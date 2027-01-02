import { shouldForceOpaqueForDither } from "./ditherReveal";
import { DISPLACEMENT_EFFECT_TYPES, LIVE_DISPLACEMENT_EFFECT_TYPES } from "./effectSvg";
import { needsSvgDisplaceCapture } from "./effectRouting";
import type { CompositionMeta, Frame, HtmlComposition, ObjectId, RGBA, TimelineComposition } from "../core/schema";
import type { FontOutlineCache } from "./fontOutlineCache";
import type { ImageAssetCache } from "./imageAssetCache";
import type { FrameRenderCache } from "./frameRenderCache";
import type { HtmlCompPlayer } from "./htmlComp";
import { globalPluginRegistry } from "./pluginRegistry";
import type { Renderer } from "./renderer";
import type { ResolvedComponent, ResolvedEffect, ResolvedObject, ResolvedScene } from "./resolved";
import { compChildFrame, isCompNestDepthAllowed } from "./compLayer";
import type { NestedCompRasterizer } from "./compFrameCapture";
import { resolve, type ExpressionEvaluator } from "./resolve";
import { resolveVideoGainForFrame } from "./videoGainOnly";
import { applyTextEl, rgbaCss } from "./textRender";
import { parseGeom3DParams } from "./geom3d/geom3dParams";
import {
  applyGeom3DText,
  clearGeom3DCanvas,
  createGeom3DCanvas,
  createGeom3DRun,
  GEOM3D_CANVAS_CLASS,
  prepareGeom3DText,
  type Geom3DCameraContext,
  type Geom3DRun,
} from "./geom3d/geom3dDomApply";
import { geom3DGlContextEpoch, releaseGeom3DGl } from "./geom3d/geom3dGl";
import {
  canReuseNestedFrame,
  nestedFrameReuseStats,
  recordNestedFrameReuse,
  recordNestedFrameReuseDuration,
  recordNestedEffectDomWrite,
  recordNestedStyleDomWrite,
  recordNestedFullRender,
  recordNestedFullRenderDuration,
  resetNestedFrameReuseStats,
  type NestedRenderEpochs,
  type NestedRenderState,
} from "./nestedFrameReuse";
import {
  geom3dWebglComponentIndex,
  planGeom3DRuns,
  resolveGeom3DCanvasHosts,
  toGeom3DLayerInfo,
  type Geom3DRunLayer,
} from "./geom3d/geom3dCanvasGroup";
import { buildMultiRingPathD, buildShapePathD, type ResolvedShapeVertex } from "./shapePath";
import { composeRings, multiPolygonToPathD } from "./shapePathBoolean";
import type { Ring } from "polygon-clipping";
import type { BooleanOp } from "../core/schema";
import { canvasToRasterBuffer, rasterBufferToCanvas } from "./pixelSort";
import { RasterRequest } from "./rasterRequest";
import { ensureWebGpuCompositor, canUseWebGpuCompositor, isWebGpuCompositorEnabled, WebGpuCompositor } from "./compositor/WebGpuCompositor";
import { renderResidentLayer, WebGl2Compositor, type ResidentLayerLease } from "./compositor/WebGL2Compositor";
import { nestedCompInstanceId, nestedResidentWarmCache } from "./compositor/nestedResidentCache";
import { processRasterChainAsync } from "./rasterProcessAsync";
import { applyFilterChainToBuffer, type RasterBuffer } from "./effectRaster";
import { resolveEffectChain, type ResolvedEffectChain } from "./effectChain";
import { clampToMediaEnd, EXPORT_VIDEO_TARGET_ATTR, isSourceContinuousAcrossCut, primeVideoElement, syncVideoElementTime, waitForVideoFrame } from "./videoElementSync";
import {
  isVideoReadyAtTarget,
  type VideoClockSample,
} from "./playbackVideoSync";
import { normalizeFootageQuality, normalizePackedPreviewSelection, effectivePackedQuality } from "./footageQuality";
import { ensureVideosPrimed, peekVideoPrimed, type VideoPrimeTarget } from "./videoWarmupCache";
import {
  applyAlphaGenlock,
  compositeSplitAlpha,
  ensureSplitAlphaCompanion,
  findSplitAlphaVideo,
  mirrorSplitAlphaVideoState,
  releaseSplitAlphaGlCompositor,
  resetAlphaGenlockRate,
  scheduleSplitAlphaRedrawWhenReady,
  setSplitAlphaPresentation,
  SPLIT_ALPHA_CANVAS_CLASS,
  SPLIT_ALPHA_MASK_SCRATCH_CLASS,
  SPLIT_ALPHA_VIDEO_CLASS,
} from "./videoSplitAlpha";
import {
  compositePackedAlpha,
  ensurePackedAlphaCompanion,
  PACKED_ALPHA_CANVAS_CLASS,
  PACKED_ALPHA_MASK_SCRATCH_CLASS,
  releasePackedAlphaGlCompositor,
  schedulePackedAlphaRedrawWhenReady,
  setPackedAlphaPresentation,
} from "./videoPackedAlpha";
import { KeyedElementPool } from "./videoElementPool";
import {
  computeVideoLookaheadWarmupTargets,
  type VideoClipLookaheadInput,
} from "./videoLookaheadWarmup";
import {
  attachPresentedClock,
  detachPresentedClock,
  getPresentedMediaTimeSec,
} from "./videoPresentedClock";
import {
  captureLayerNode,
  compositeExportFrame,
  type ExportChain,
  type ExportLayer,
  type ExportTaggedElement,
  type NestedCompositeMeta,
} from "./exportComposite";
import type { EffectFilter } from "./plugin";
import type { BlendMode, TrackMatteMode } from "../core/schema";
import { isCssBlendMode } from "./blendCompose";
import { multiply, translation, type Mat4 } from "./mat4";
import {
  applyMatteSourceLayout,
  clearMatteSourceStyle,
  clearTrackMatteFillHost,
  ensureTrackMatteFillStructure,
  ensureTrackMatteResultCanvas,
  hideTrackMatteSources,
  markTrackMatteFillHost,
  showTrackMatteSourcesForTeardown,
} from "./trackMatteDom";
import { composeTrackMatteToCanvas } from "./trackMatteCapture";
import { staticLayerCaptureSignature } from "./staticLayerCaptureCache";
import {
  directVideoCaptureDescriptor,
  type DirectVideoCaptureDescriptor,
  type DirectVideoCaptureSource,
} from "./directVideoCapture";
import { directTextContentKey, type DirectTextCaptureSource } from "./directTextCapture";
import { directSolidCaptureDescriptor, type DirectSolidCaptureDescriptor } from "./directSolidCapture";
import {
  directImageCaptureDescriptor,
  type DirectImageCaptureDescriptor,
  type DirectImageCaptureSource,
} from "./directImageCapture";

// §8 DomRenderer — フラット matrix3d レンダラ。
// 各 ResolvedObject を root の兄弟 div として並べる。ネストしない。
// transform-origin:0 0（anchor は行列に内包済み, §6.3）。
// opacity は per-object（CSS opacity は子へ合成される stacking context を作るため、
// 兄弟フラット配置で回避, §5.4-note）。
//
// background は CompositionMeta（mount で受け取る, §8 シグネチャ）から取る。
// ResolvedScene には載せない（INV-3: レンダラは ResolvedScene のみ受け取るが、静的 comp メタは mount 経由）。
//
// 子要素はフレーム毎に innerHTML で破棄せず **reconcile** する（<img> の再読み込み flicker 回避）。
// component の型シグネチャが変わったときだけ作り直す。

/** §11.4 カット・折り返しの何秒前から次の動画を頭出しするか。長 GOP / 4K の seek が収まる長さ。 */
const LOOKAHEAD_SEC = 2;
/** 同時に頭出しする動画の上限（表示中の動画のデコードを邪魔しないため）。 */
const MAX_LOOKAHEAD_VIDEOS = 3;
/** 表示していない <video> を残す上限。 */
const MAX_IDLE_VIDEOS = 4;
const BASE_Z = 10; // z-index はこの値を起点に zOrder*BASE_Z で割り当てる

const SVG_NS = "http://www.w3.org/2000/svg";

/** Operation-count benchmark hook: live nested subtrees that passed the same-frame reuse guard. */
export function domRendererNestedFullRenderCount(): number {
  return nestedFrameReuseStats().fullRenders;
}

export function resetDomRendererNestedFullRenderCount(): void {
  resetNestedFrameReuseStats();
}

/** §6.5b / §23.3b — 3D 層のみ cameraPre を掛け、2D 層は免除。 */
function objectWorldTransformWithCamera(cameraPre: Mat4 | null, obj: ResolvedObject): Mat4 {
  return cameraPre && obj.threeD === true
    ? multiply(cameraPre, obj.worldTransform)
    : obj.worldTransform;
}

/**
 * §5.4d 描画モードを div の style に反映する（トップレベル・ネスト comp 共用の純ヘルパ）。
 * 16種: `mix-blend-mode`（normal はクリア）。ラスター化ゼロのネイティブ合成。
 * 旧 dither 経路の mask 残留を防ぐため毎フレーム mask をクリアする。
 */
function setBlendModeStyle(el: HTMLElement, blend: BlendMode): void {
  const s = el.style;
  s.setProperty("mask-image", "");
  s.setProperty("-webkit-mask-image", "");
  s.mixBlendMode = isCssBlendMode(blend) ? blend : "";
}

function layerCaptureCacheKeyWithResources(div: HTMLElement, baseKey: string | null): string | null {
  if (!baseKey) return null;
  const images = [...div.querySelectorAll("img")];
  if (images.length === 0) return baseKey;
  const resources: string[] = [];
  for (const image of images) {
    if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return null;
    resources.push(`${image.currentSrc || image.src}|${image.naturalWidth}x${image.naturalHeight}`);
  }
  return `${baseKey}|images:${resources.join(";")}`;
}

/** 焼いた調整レイヤーの下に隠れているレイヤーの印。CSS は mount() が root に置く。 */
const UNDER_ADJUSTMENT_ATTR = "data-mafter-under-adjustment";
const ROOT_ATTR = "data-mafter-root";

/** WebGL2 の合成器は 1 つを使い回すので、同時に 2 枚を描かない。 */
let composeQueue: Promise<unknown> = Promise.resolve();
function composeExclusively<T>(compose: () => Promise<T>): Promise<T> {
  const run = composeQueue.then(compose);
  composeQueue = run.catch(() => undefined);
  return run;
}

interface ObjectEntry {
  div: HTMLDivElement;
  /** §5.4f トラックマット塗り時は inner（transform+content）。それ以外は div。 */
  contentRoot: HTMLDivElement;
  childSig: string; // component 型の連結。変化したら子を作り直す
  fxSig: string; // effect 型/順序/有効状態/props。変化したら svg defs を作り直す
  /** §27.5.1 syncSvgFilters が最後に defs へ書いた primitives の signature（svgRoot 併存確認込みで比較）。一致時は <defs> 再構築をスキップ。 */
  svgFiltersKey: string | null;
  children: HTMLElement[];
  svgRoot: SVGSVGElement | null;
  rasterCanvas: HTMLCanvasElement | null;
  residentLease: ResidentLayerLease | null;
  contentHidden: boolean;
  rasterRunKey: string;
  rasterRequest: RasterRequest;
  rasterPendingCurrent: (() => boolean) | null;
  rasterCompletedKey: string | null;
  /** 焼き込みの実行中か。実行中に来た依頼は最新の 1 件だけ rasterQueued に残す（§27.12）。 */
  rasterRunning: boolean;
  rasterWork: Promise<void> | null;
  rasterQueued: (() => Promise<void>) | null;
  /** 調整レイヤー raster 合成時に背面へ隠したレイヤーを指す adjustment object id */
  suppressedForAdjustment: string | null;
  /** §27.3 displacement filter region 用（applyEffects で設定） */
  fxLayerW: number;
  fxLayerH: number;
  fxMaxDisplaceScale: number;
  /** adjustment + displacement → backdrop-filter 経路 */
  fxUseBackdropDisplace: boolean;
  /** §5.4d 現フレームの描画モード（capture コンポジタが参照） */
  blendMode: BlendMode;
  /** §6.5b export 調整 backdrop capture 用（threeD 層のスナップショット化） */
  threeD: boolean;
  /** §27.4 現フレームが調整レイヤーか（exportComposite の z 順合成で参照） */
  isAdjustment: boolean;
  /** §27.4 export — 解決済み effect chain（exportComposite が背面 master へ適用）。非調整は null。 */
  exportChain: ExportChain | null;
  /** §5.4f マット源（最終合成に出さない） */
  isTrackMatteSource: boolean;
  /** §5.4f トラックマット塗り（full-comp host + mask） */
  hasTrackMatte: boolean;
  /** browser video export用の安全なstatic capture signature。対象外はnull。 */
  captureCacheKey: string | null;
  /** browser video exportでforeignObjectを省ける単純2D video。対象外はnull。 */
  directVideoCapture: DirectVideoCaptureDescriptor | null;
  /** browser video exportでforeignObjectを省ける単純2D solid。対象外はnull。 */
  directSolidCapture: DirectSolidCaptureDescriptor | null;
  /** browser video exportでforeignObjectを省ける単純2D image。対象外はnull。 */
  directImageCapture: DirectImageCaptureDescriptor | null;
  /** browser video exportでGPUに描かせる文字の見た目signature。対象外はnull。 */
  directTextKey: string | null;
  /**
   * 通常経路（非 matte・非 matte-source）ホスト transform/opacity の同値書込抑制用 last-value。
   * matte/matte-source/childrenRebuilt に入るフレームで null 化し、通常経路へ戻った初回に
   * 必ず書き直させる（モード切替後に古い transform/opacity が残るのを防ぐ）。
   * 値の計算式自体は変えない・出力は従来と等価（WP-4・INV-2 不変）。
   * zIndex は clearMatteSourceStyle が毎フレーム "" に戻すためキャッシュ不可（無条件書込）。
   */
  lastTransform: string | null;
  lastOpacity: string | null;
}

function directVideoCaptureWithElement(entry: ObjectEntry): DirectVideoCaptureSource | null {
  const descriptor = entry.directVideoCapture;
  if (!descriptor) return null;
  const videos = [...entry.div.querySelectorAll("video")];
  if (videos.length !== 1 || entry.div.querySelector("canvas")) return null;
  const video = videos[0];
  if (!(video instanceof HTMLVideoElement)) return null;
  return { ...descriptor, video };
}

function directTextCapture(entry: ObjectEntry): DirectTextCaptureSource | null {
  const element = entry.children[0];
  if (entry.directTextKey === null || entry.children.length !== 1 || !element) return null;
  if (element.querySelector("canvas, video, img")) return null;
  const opacity = Number(entry.div.style.opacity || "1");
  return { element, contentKey: entry.directTextKey, transform: entry.div.style.transform, opacity };
}

function directImageCaptureWithElement(entry: ObjectEntry): DirectImageCaptureSource | null {
  const descriptor = entry.directImageCapture;
  if (!descriptor) return null;
  const images = [...entry.div.querySelectorAll("img")];
  if (images.length !== 1 || entry.div.querySelector("canvas")) return null;
  const image = images[0];
  if (!(image instanceof HTMLImageElement) || !image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return null;
  // 埋め込み素材（数 MB の data URL）を毎フレーム URL として解析しない。
  if (/^(?:data|blob):/.test(image.getAttribute("src") ?? "")) return { ...descriptor, image };
  try {
    const url = new URL(image.currentSrc || image.src, document.baseURI);
    if (url.protocol !== "blob:" && url.protocol !== "data:" && url.origin !== location.origin && image.crossOrigin === null) return null;
  } catch {
    return null;
  }
  return { ...descriptor, image };
}

/** 1 フレームぶんの 3D レイヤーの描き分け（§5.5f-1 / §5.5f-2）。 */
interface Geom3DFramePlan {
  /** WebGL レイヤー id → depth を共有するグループの id。 */
  depthGroups: Map<string, string>;
  /** WebGL レイヤー id → canvas を宿すレイヤー id。 */
  canvasHosts: Map<string, string>;
  /** canvas を宿すレイヤー id → 描画のまとまり。 */
  runs: Map<string, Geom3DRun>;
  /** GL の中で opacity を掛けるレイヤー id → opacity。DOM 側の opacity は 1 にする。 */
  bakedOpacity: Map<string, number>;
}

const EMPTY_GEOM3D_PLAN: Geom3DFramePlan = {
  depthGroups: new Map(),
  canvasHosts: new Map(),
  runs: new Map(),
  bakedOpacity: new Map(),
};

let nextNestedOwnerId = 1;

export class DomRenderer implements Renderer {
  readonly kind = "dom" as const;

  private root: HTMLDivElement | null = null;
  private entries = new Map<string, ObjectEntry>();
  private currentComp: CompositionMeta | null = null;
  private rasterPending = new Set<Promise<void>>();
  /** §5.4f 現フレームにトラックマット塗りがあるか。 */
  private frameHasTrackMatte = false;

  /** §5.4f export / 経路判定。 */
  hasTrackMatteLayers(): boolean {
    return this.frameHasTrackMatte;
  }
  /** §5.4f matteId → mode。 */
  private trackMatteGeneration=0;
  private trackMatteModeBySourceId = new Map<string, TrackMatteMode>();
  /** §5.4f fillId → matteId（可視マットのみ）。 */
  private trackMattePairByFillId = new Map<string, string>();
  /** §5.4f 非同期合成の in-flight。 */
  private trackMattePending = new Set<Promise<void>>();
  /** §5.4f ペア sig → 再合成スキップ。 */
  private trackMatteSigByFillId = new Map<string, string>();

  /**
   * §11.4 カット境界の `<video>` 要素再利用プール。key=assetId、value=離脱して空いた要素。
   * 同一動画の連結カットで境界レイヤーが入れ替わる際、破棄→新規生成（=再ロード/再デコード）の
   * 代わりに同一アセットの decode 済み要素を再利用してデコードギャップ（空フレーム・音の再初期化）を防ぐ。
   * preview/bundle 専用。export 経路は waitForVideoFrame がデコードを待つため決定論不変（INV-2）。
   */
  private videoPool = new KeyedElementPool<HTMLVideoElement>();
  /** §11.4 先読み warm-up でプールへ投入した <video>（scrub/停止時に明示破棄）。 */
  private lookaheadVideos = new Map<string, HTMLVideoElement>();
  /** 先読み判定用の comp 内 video クリップ一覧（PreviewPanel / BundlePlayer が注入）。 */
  private videoLookaheadClips: VideoClipLookaheadInput[] | null = null;

  // §7 HTML comp サポート: HtmlCompPlayer を注入（optional）。
  // mount 後に setHtmlPlayer() で差し替え可。
  private htmlPlayer: HtmlCompPlayer | null = null;

  /**
   * pixelStretch 動的解像度用の実効レンダースケール（デバイス解像度 / 表示解像度、>=1）。既定 1。
   * preview は zoom>1 のとき PreviewPanel が zoom×dpr を注入、bundle player は表示サイズから導出。
   * export(mp4/webm/PNG) は 1:1 なので既定 1 のまま。live filter の再ラスタ解像度に追随して
   * 変位マップを細分化するためだけに使う（scene 解決値・INV-2 には影響しない）。
   */
  private renderScale = 1;
  private nestedModeEpoch = 0;
  private nestedResourceEpoch = 0;
  private nestedEvaluatorEpoch = 0;
  /** C3 warm cache の owner 識別子（epoch は renderer ごとに 0 から振るため別インスタンスと衝突する）。 */
  private readonly nestedOwnerId = nextNestedOwnerId++;
  setRenderScale(scale: number): void {
    const next = Number.isFinite(scale) && scale > 0 ? scale : 1;
    if (next !== this.renderScale) this.nestedModeEpoch++;
    this.renderScale = next;
  }

  // §26.4 テキスト品質モード
  private textQuality: "draft" | "precise" = "precise";
  /** 今フレームで写し取りがあるか（frameNeedsCapture）。 */
  private captureFrame = false;
  /** 写し取った画には document の @font-face が効かないので、写し取るフレームは文字を輪郭で描く。 */
  private frameTextQuality: "draft" | "precise" = "precise";
  private fontCache: FontOutlineCache | null = null;
  private imageCache: ImageAssetCache | null = null;
  private frameRenderCache: FrameRenderCache | null = null;
  /** §28.11 ネスト comp の comp 単位ラスタライザ（注入式・optional） */
  private nestedCompRasterizer: NestedCompRasterizer | null = null;
  /** 現フレームに adjustment + displacement がある（下位 overflow 方針用） */
  private compHasAdjustmentDisplace = false;
  /** §23.3d export — 現フレームに再帰合成が必要なネスト comp があるか（exportComposite 高速経路の除外判定）。 */
  private frameHasNestedComposite = false;
  /** §6.5b per-object カメラ前置行列 = translate(cx,cy,P)·view。3D 層にのみ掛ける。null = カメラなし。 */
  private cameraPre: Mat4 | null = null;
  /** §5.5f 3D-extrude text の実 MVP 投影用。cameraPre と対の fov（度）。カメラなし時は null。 */
  private cameraFov: number | null = null;
  /** §5.5f-1/-2 現フレームの 3D レイヤーの描き分け（毎フレーム純関数で解き直す）。 */
  private geom3dPlan: Geom3DFramePlan = EMPTY_GEOM3D_PLAN;
  /** host レイヤー id → canvas。フレームをまたいで保持し、host でなくなったら解放する。 */
  private geom3dGroupCanvases = new Map<string, HTMLCanvasElement>();
  /** §5.5f-2 連続する 3D レイヤーを 1 枚の canvas にまとめるか（編集画面のプレビュー専用）。 */
  private mergeGeom3DLayers = false;
  /** §5.5f-2 トップレベルの 3D canvas の画素密度。null = devicePixelRatio。 */
  private geom3dPixelScale: number | null = null;

  /**
   * §5.5f-2 編集画面のプレビュー用の描き方。連続する 3D レイヤーを 1 枚にまとめ、canvas を文字の範囲と
   * 表示中の画素数まで小さくする。レイヤーを 1 枚ずつ取り出す書き出し経路では使わない。
   */
  setGeom3DPreviewMode(opts: { merge: boolean; pixelScale: number | null }): void {
    if (opts.merge !== this.mergeGeom3DLayers) this.nestedModeEpoch++;
    this.mergeGeom3DLayers = opts.merge;
    this.geom3dPixelScale = opts.pixelScale;
  }
  /** §27.12 hold-last raster（full displacement 用）。 */
  /** §27.4 auto_raster_mp4 — mp4/png export 時に Live調整も comp 背面 capture へ回す
   *  （backdrop-filter は foreignObject ラスタ化で消えるため）。web bundle/preview では false。 */
  private forceAdjustmentRaster = false;
  /** §27.4.1 export — Live 調整 bake を zOrder 直列化（preview compositor 相当） */
  /** §27.4 export — オフDOM コンポジタ（exportComposite.ts）が調整合成を担う。true の間、
   *  調整レイヤーは live DOM を破壊せず effect chain を entry.exportChain に保存するだけ。 */
  private exportCompositeMode = false;
  /** preview 再生中は video を play() で進め、フレーム毎 seek を避ける。 */
  private previewVideoPlayback = false;
  /** export 中は video を play ステップで進め、毎フレーム seek を避ける。 */
  private exportVideoStep = false;
  /** §11.4 映像が遅れてもタイムラインが待たない（音声マスター・hold 断念後）。追いつき seek の補正に使う。 */
  private timelineRunsFree = false;
  /** §11.7 bundle: true の間は playbackMode 中でも video を unmute しない（autoplay ポリシー回避）。 */
  private muteVideoPlayback = false;
  /**
   * fix-plan-v2plus (bundle 専用): 音声を別 <audio> 要素へ抽出済みの video オブジェクトID集合。
   * 該当する <video> は muteVideoPlayback の解除（gesture unmute）後も常時ミュートのまま
   * （音は BundleAudioClock の <audio> 要素側から鳴る＝二重音声防止）。null/未設定 = 全て通常挙動
   * （既存 export / editor preview はこのオプションを一切セットしないため無関係・無回帰）。
   */
  private persistentlyMutedVideoIds: ReadonlySet<string> | null = null;
  private previewLoop: { enabled: boolean; loopStart: Frame; loopEnd: Frame } = {
    enabled: false,
    loopStart: 0,
    loopEnd: 0,
  };
  private lastRenderedFrame: Frame | null = null;

  setPreviewRenderOptions(opts: {
    forceAdjustmentRaster?: boolean;
    exportCompositeMode?: boolean;
    previewVideoPlayback?: boolean;
    exportVideoStep?: boolean;
    muteVideoPlayback?: boolean;
    timelineRunsFree?: boolean;
    persistentlyMutedVideoIds?: ReadonlySet<string> | null;
    loop?: { enabled: boolean; loopStart: Frame; loopEnd: Frame };
  }): void {
    const previousMode = [
      this.forceAdjustmentRaster,
      this.exportCompositeMode,
      this.previewVideoPlayback,
      this.exportVideoStep,
      this.muteVideoPlayback,
      this.persistentlyMutedVideoIds,
      this.previewLoop.enabled,
      this.previewLoop.loopStart,
      this.previewLoop.loopEnd,
    ];
    if (opts.forceAdjustmentRaster !== undefined) this.forceAdjustmentRaster = opts.forceAdjustmentRaster;
    if (opts.exportCompositeMode !== undefined) this.exportCompositeMode = opts.exportCompositeMode;
    if (opts.exportVideoStep !== undefined) this.exportVideoStep = opts.exportVideoStep;
    if (opts.muteVideoPlayback !== undefined) this.muteVideoPlayback = opts.muteVideoPlayback;
    if (opts.timelineRunsFree !== undefined) this.timelineRunsFree = opts.timelineRunsFree;
    if (opts.persistentlyMutedVideoIds !== undefined) this.persistentlyMutedVideoIds = opts.persistentlyMutedVideoIds;
    if (opts.loop !== undefined) this.previewLoop = opts.loop;
    if (opts.previewVideoPlayback !== undefined) {
      if (this.previewVideoPlayback && !opts.previewVideoPlayback) {
        this.pauseAllVideos();
        this.clearVideoLookaheadWarmups();
      }
      this.previewVideoPlayback = opts.previewVideoPlayback;
    }
    const nextMode = [
      this.forceAdjustmentRaster,
      this.exportCompositeMode,
      this.previewVideoPlayback,
      this.exportVideoStep,
      this.muteVideoPlayback,
      this.persistentlyMutedVideoIds,
      this.previewLoop.enabled,
      this.previewLoop.loopStart,
      this.previewLoop.loopEnd,
    ];
    if (previousMode.some((value, index) => value !== nextMode[index])) this.nestedModeEpoch++;
  }

  /**
   * §11.4 タイムラインの hold 中に呼ぶ。描画が止まっている間も、遅れていない動画が
   * 先へ走らないようにする。
   */
  syncHeldVideos(fps: number): void {
    if (!this.previewVideoPlayback) return;
    this.forEachVideoElement((video, objectId) => {
      const targetSec = Number(video.dataset.mafterTargetSec);
      if (!Number.isFinite(targetSec)) return;
      syncVideoElementTime(video, targetSec, fps, {
        playbackMode: true,
        forceMuted: this.muteVideoPlayback || (this.persistentlyMutedVideoIds?.has(objectId) ?? false),
        presentedSec: getPresentedMediaTimeSec(video) ?? undefined,
      });
    });
  }

  setTextQuality(mode: "draft" | "precise"): void {
    if (mode !== this.textQuality) this.nestedModeEpoch++;
    this.textQuality = mode;
  }

  setFontCache(cache: FontOutlineCache | null): void {
    if (cache !== this.fontCache) this.nestedResourceEpoch++;
    this.fontCache = cache;
  }

  setImageCache(cache: ImageAssetCache | null): void {
    if (cache !== this.imageCache) this.nestedResourceEpoch++;
    this.imageCache = cache;
  }

  /** Font/image decode or asset replacement completed inside an already-injected cache instance. */
  invalidateNestedResources(): void {
    this.nestedResourceEpoch++;
  }

  setFrameRenderCache(cache: FrameRenderCache | null): void {
    this.frameRenderCache = cache;
  }

  /** §28.11 — ラスター化対象のネスト comp を comp 単位画像で描く rasterizer を注入。 */
  setNestedCompRasterizer(rasterizer: NestedCompRasterizer | null): void {
    this.nestedCompRasterizer = rasterizer;
  }

  setHtmlPlayer(player: HtmlCompPlayer | null): void {
    this.htmlPlayer = player;
  }

  mount(container: HTMLElement, comp: CompositionMeta): void {
    this.dispose();
    const root = document.createElement("div");
    root.style.cssText = [
      "position:relative",
      "overflow:hidden",
      "transform-style:preserve-3d",
      "width:100%",
      "height:100%",
      "isolation:isolate",
    ].join(";");
    if (comp.background) root.style.background = rgbaCss(comp.background);
    root.setAttribute(ROOT_ATTR, "");
    const style = document.createElement("style");
    style.textContent = `[${ROOT_ATTR}]>[${UNDER_ADJUSTMENT_ATTR}]{visibility:hidden}`;
    root.appendChild(style);
    container.appendChild(root);
    this.root = root;
    this.currentComp = comp;
    this.lastRenderedFrame = null;
  }

  renderFrame(scene: ResolvedScene, frame: Frame): void {
    if (!this.root) return;
    const previousRenderedFrame = this.lastRenderedFrame;
    const loopWrapFrame =
      this.previewVideoPlayback &&
      this.previewLoop.enabled &&
      previousRenderedFrame !== null &&
      previousRenderedFrame > frame &&
      frame === this.previewLoop.loopStart;

    const captureFrame = !this.exportCompositeMode && this.frameNeedsCapture(scene);
    if (captureFrame !== this.captureFrame) this.nestedModeEpoch++;
    this.captureFrame = captureFrame;
    this.frameTextQuality = captureFrame ? "precise" : this.textQuality;

    this.compHasAdjustmentDisplace = scene.objects.some(
      (o) =>
        o.isAdjustment === true &&
        (o.effects ?? []).some((e) => e.enabled && DISPLACEMENT_EFFECT_TYPES.has(e.type)),
    );

    // §23.3d export — renderNestedComp が「再帰合成が必要なネスト comp」を見つけたら true にする。
    this.frameHasNestedComposite = false;
    this.frameHasTrackMatte = scene.objects.some((o) => o.trackMatte !== undefined);

    // camera / perspective (§6.5 / §6.5b)
    this.cameraPre = this.setupCameraRig(this.root, scene);
    this.cameraFov = scene.camera?.fov ?? null;

    // §5.4f: matteId → fill（マット源を fillHost 内へ載せるため）
    const fillByMatteId = new Map<string, ResolvedObject>();
    this.trackMatteModeBySourceId.clear();
    this.trackMattePairByFillId.clear();
    const visibleIds = new Set(scene.objects.map((o) => o.id));
    for (const obj of scene.objects) {
      if (obj.trackMatte) {
        fillByMatteId.set(obj.trackMatte.matteId, obj);
        this.trackMatteModeBySourceId.set(obj.trackMatte.matteId, obj.trackMatte.mode);
        if (visibleIds.has(obj.trackMatte.matteId)) {
          this.trackMattePairByFillId.set(obj.id, obj.trackMatte.matteId);
        }
      }
    }

    const seen = new Set<string>();
    for (const obj of scene.objects) {
      if (!obj.isNull) seen.add(obj.id);
    }

    // 離脱オブジェクトの削除は入場処理より前に行う。
    // §11.4 カット境界（離脱と入場が同一フレーム）で、入場レイヤーが子 <video> を生成する前に
    // 離脱レイヤーの <video> をプールへ退避しておかないと再利用できない（順序が肝）。
    for (const [id, entry] of this.entries) {
      if (!seen.has(id)) {
        this.restoreAdjustmentSuppression(id);
        // §11.4 配下の <video> は破棄せずプールへ退避（同一アセットのカット境界で再利用する）。
        this.stashVideosToPool(entry);
        if (!this.exportVideoStep) this.stashNestedVideos(entry.div);
        // 離脱オブジェクトごと div を破棄する前に split/packed alpha の GL compositor を明示解放
        // する（予算カウンタ・実 GL context のリーク防止。node.remove() だけでは解放されない）。
        this.releaseAlphaGlCompositorsUnder(entry.div);
        entry.div.remove();
        this.releaseResidentLease(entry);
        this.entries.delete(id);
        this.htmlPlayer?.unmountObject(id);
      }
    }

    this.geom3dPlan = this.planGeom3D(scene, this.geom3dGroupCanvases, this.geom3dPixelScale);

    const compW = scene.width;
    const compH = scene.height;

    for (const obj of scene.objects) {
      if (obj.isNull) continue;
      let entry = this.entries.get(obj.id);
      if (!entry) {
        const div = document.createElement("div");
        div.style.position = "absolute";
        div.style.top = "0";
        div.style.left = "0";
        div.style.transformOrigin = "0 0";
        div.dataset.objectId = obj.id;
        this.root.appendChild(div);
        entry = {
          div,
          contentRoot: div,
          childSig: "",
          fxSig: "",
          svgFiltersKey: null,
          children: [],
          svgRoot: null,
          rasterCanvas: null,
          residentLease: null,
          contentHidden: false,
          rasterRunKey: "",
          rasterRequest: new RasterRequest(),
          rasterPendingCurrent: null,
          rasterCompletedKey: null,
          rasterRunning: false,
          rasterWork: null,
          rasterQueued: null,
          suppressedForAdjustment: null,
          fxLayerW: 0,
          fxLayerH: 0,
          fxMaxDisplaceScale: 0,
          fxUseBackdropDisplace: false,
          blendMode: "normal",
          threeD: false,
          isAdjustment: false,
          exportChain: null,
          isTrackMatteSource: false,
          hasTrackMatte: false,
          captureCacheKey: null,
          directVideoCapture: null,
          directSolidCapture: null,
          directImageCapture: null,
          directTextKey: null,
          lastTransform: null,
          lastOpacity: null,
        };
        this.entries.set(obj.id, entry);
      }
      entry.threeD = obj.threeD === true;
      entry.isTrackMatteSource = obj.isTrackMatteSource === true;
      entry.hasTrackMatte = obj.trackMatte !== undefined;
      entry.captureCacheKey = staticLayerCaptureSignature(obj);
      entry.directVideoCapture = directVideoCaptureDescriptor(obj);
      entry.directSolidCapture = directSolidCaptureDescriptor(obj);
      entry.directImageCapture = directImageCaptureDescriptor(obj);
      entry.directTextKey = directTextContentKey(obj);

      // §5.4f: 塗りを先に host 化し、マット源は fillHost の子（destination-in/out）。
      if (obj.trackMatte) {
        if (entry.div.parentElement !== this.root) this.root.appendChild(entry.div);
        ensureTrackMatteFillStructure(entry.div, compW, compH);
      } else if (obj.isTrackMatteSource) {
        const fillObj = fillByMatteId.get(obj.id);
        const fillEntry = fillObj ? this.entries.get(fillObj.id) : undefined;
        if (fillEntry) {
          ensureTrackMatteFillStructure(fillEntry.div, compW, compH);
          if (entry.div.parentElement !== fillEntry.div) {
            fillEntry.div.appendChild(entry.div);
          }
        }
      } else if (entry.div.parentElement !== this.root) {
        this.root.appendChild(entry.div);
        clearMatteSourceStyle(entry.div);
      }

      this.applyObject(entry, obj, frame, compW, compH, loopWrapFrame);
    }
    // Fill is below its matte in z order. Capture only after every source entry is updated,
    // including the very first frame and newly arriving matte layers.
    for(const obj of scene.objects){
      const entry=this.entries.get(obj.id);
      if(entry&&obj.trackMatte)this.scheduleTrackMatteCompose(obj,entry,frame,compW,compH);
    }

    // §11.4 入場処理で再利用されずプールに残った <video> を静音（離脱クリップの音漏れ防止）。
    this.quiescePooledVideos();
    // ブラウザは同時に持てるメディア数に上限があり、溜め込むと新しい動画が読み込めなくなる。
    const warming = new Set(this.lookaheadVideos.values());
    for (const el of this.videoPool.trim(MAX_IDLE_VIDEOS, (v) => warming.has(v))) this.teardownVideoElement(el);

    // §11.4 異なるアセット間カット境界 — 再生中のみ in 点が近い clip を offscreen で先読み prime しプールへ投入。
    this.scheduleVideoLookaheadWarmup(frame);
    this.lastRenderedFrame = frame;
  }

  /** §5.5f-1/-2 この scene の 3D レイヤーをどの canvas にどの順で描くかを決め、canvas を用意する。 */
  private planGeom3D(
    scene: ResolvedScene,
    canvases: Map<string, HTMLCanvasElement>,
    pixelScale: number | null,
  ): Geom3DFramePlan {
    const layers = scene.objects.map((obj) => this.toGeom3DRunLayer(obj));
    const depthGroups = resolveGeom3DCanvasHosts(layers);
    const groupSizes = new Map<string, number>();
    for (const host of depthGroups.values()) groupSizes.set(host, (groupSizes.get(host) ?? 0) + 1);

    const objects = new Map(scene.objects.map((obj) => [obj.id, obj]));
    for (const layer of layers) {
      const obj = objects.get(layer.id);
      if (!layer.mergeable || !obj || obj.opacity >= 1) continue;
      const grouped = (groupSizes.get(depthGroups.get(layer.id) ?? "") ?? 1) > 1;
      // 共有グループの opacity は host の div にまとめて掛かるので、メンバー単位には置き換えられない。
      // 厚み 0 は表と裏が同じ深度に重なり、半透明の描き方だと見える面が変わる。
      if (grouped ? depthGroups.get(layer.id) === layer.id : parseGeom3DParams(obj.components[0]?.props ?? {}).depth <= 0) layer.mergeable = false;
    }

    const { canvasHosts, merged } = planGeom3DRuns(layers, depthGroups);
    const runs = new Map<string, Geom3DRun>();
    const bakedOpacity = new Map<string, number>();
    const mergeable = new Set(layers.filter((l) => l.mergeable).map((l) => l.id));
    for (const [id, hostId] of canvasHosts) {
      if (!runs.has(hostId)) {
        let canvas = canvases.get(hostId);
        if (!canvas) {
          canvas = createGeom3DCanvas();
          canvases.set(hostId, canvas);
        }
        runs.set(hostId, mergeable.has(hostId)
          ? createGeom3DRun(canvas, true, pixelScale ?? undefined)
          : createGeom3DRun(canvas));
      }
      if (!merged.has(hostId)) continue;
      const grouped = (groupSizes.get(depthGroups.get(id) ?? "") ?? 1) > 1;
      bakedOpacity.set(id, grouped ? 1 : (objects.get(id)?.opacity ?? 1));
    }
    for (const [hostId, canvas] of canvases) {
      if (runs.has(hostId)) continue;
      releaseGeom3DGl(canvas);
      canvas.remove();
      canvases.delete(hostId);
    }
    return { depthGroups, canvasHosts, runs, bakedOpacity };
  }

  private toGeom3DRunLayer(obj: ResolvedObject): Geom3DRunLayer {
    const info = toGeom3DLayerInfo(obj);
    if (info.webgl) {
      // フォント未ロード等で 2D に落ちるレイヤーを host にすると、同じ canvas の他のレイヤーごと消える。
      const props = obj.components[geom3dWebglComponentIndex(obj.components)]?.props ?? {};
      info.webgl = obj.isNull !== true
        && prepareGeom3DText(props, textComponentFont(props, this.fontCache), parseGeom3DParams(props)) !== null;
    }
    const color = obj.components[0]?.props["color"] as RGBA | undefined;
    return {
      ...info,
      // camera は何も描かないので、まとまりを切る理由にならない。
      transparentToChain: info.transparentToChain || obj.components.every((c) => c.type === "camera" || c.type === "audio"),
      mergeable:
        this.mergeGeom3DLayers
        && info.webgl
        && obj.components.length === 1
        && obj.blendMode === "normal"
        && obj.isAdjustment !== true
        && obj.trackMatte === undefined
        && obj.isTrackMatteSource !== true
        && !(obj.effects ?? []).some((e) => e.enabled)
        && (color?.a ?? 1) >= 1,
    };
  }

  /** 3D レイヤー 1 つを描くための文脈。どの canvas に、どの depth グループで描くかを含む。 */
  private geom3dContext(
    plan: Geom3DFramePlan,
    obj: ResolvedObject,
    cameraPre: Mat4 | null,
    fov: number | null,
    compW: number,
    compH: number,
  ): Geom3DCameraContext {
    // §6.5b: 2D 層（threeD=false）はカメラ免除 — CSS 側の objectWorldTransformWithCamera と同じ規約を
    // GL の mvp にも適用する（でないと 3D OFF の extrude text だけカメラに捕まる）。
    const use3D = obj.threeD === true;
    const hostId = plan.canvasHosts.get(obj.id);
    return {
      cameraPre: use3D ? cameraPre : null,
      fov: use3D ? fov : null,
      world: obj.worldTransform,
      compW,
      compH,
      run: hostId ? plan.runs.get(hostId) ?? null : null,
      isHost: hostId === obj.id,
      depthGroup: plan.depthGroups.get(obj.id),
      opacity: plan.bakedOpacity.get(obj.id),
    };
  }

  /**
   * §2.1/§2.2 — root 配下の split/packed alpha 合成 canvas の GL compositor を明示解放する
   * （予算カウンタ・実 GL context のリーク防止。呼び出し側で node.remove()/root.remove() する前に呼ぶ）。
   */
  private releaseAlphaGlCompositorsUnder(root: ParentNode): void {
    for (const canvas of root.querySelectorAll(`canvas.${SPLIT_ALPHA_CANVAS_CLASS}`)) {
      if (canvas instanceof HTMLCanvasElement) releaseSplitAlphaGlCompositor(canvas);
    }
    for (const canvas of root.querySelectorAll(`canvas.${PACKED_ALPHA_CANVAS_CLASS}`)) {
      if (canvas instanceof HTMLCanvasElement) releasePackedAlphaGlCompositor(canvas);
    }
    // §5.5f geom3d — オブジェクト削除時に canvas の画素メモリを明示解放。
    for (const canvas of root.querySelectorAll(`canvas.${GEOM3D_CANVAS_CLASS}`)) {
      if (canvas instanceof HTMLCanvasElement) releaseGeom3DGl(canvas);
    }
  }

  /**
   * §11.4 離脱した entry の `<video>` を assetId 単位プールへ退避する（破棄しない）。
   * DOM から外すだけで **pause/mute はしない**: 同一フレームで入場レイヤーが同一アセットを
   * 再利用する場合に再生を止めると、内蔵音声が一瞬ミュート→再 seek→再 play で「急落→急上昇」
   * （ぶつ切り）になる。`<video>` は DOM から外しても再生継続する。再利用されず残った要素は
   * `quiescePooledVideos`（add ループ後）で pause+mute する＝遅延静音で音漏れも防ぐ。
   */
  private stashVideosToPool(entry: ObjectEntry): void {
    for (const el of entry.children) {
      if (!(el instanceof HTMLVideoElement)) continue;
      const assetId = el.dataset.mafterVideoAsset;
      if (!assetId) continue;
      if (el.parentNode) el.parentNode.removeChild(el);
      this.videoPool.stash(assetId, el);
    }
  }

  /** §11.4 画面から外れるネスト comp 配下の `<video>` もプールへ退避する（live 専用）。 */
  private stashNestedVideos(root: Element): HTMLVideoElement[] {
    // split alpha の mask 動画も同じ asset 名を持つが、中身は別の絵なので退避しない。
    const videos = [...root.querySelectorAll<HTMLVideoElement>(`video[data-mafter-video-asset]:not(.${SPLIT_ALPHA_VIDEO_CLASS})`)];
    for (const el of videos) {
      el.remove();
      this.videoPool.stash(el.dataset.mafterVideoAsset!, el);
    }
    return videos;
  }

  /**
   * §11.4 同一アセットの空き `<video>` をプールから1つ取り出す（無ければ null）。
   * 途切れず続く要素 → 読み出し位置が targetSec に近い要素（先読み済み）の順に選ぶ。
   */
  private acquireVideoFromPool(assetId: string, targetSec: number, frame: Frame, fps: number): HTMLVideoElement | null {
    const el = this.videoPool.acquire(assetId, (v) => {
      const prevSec = v.dataset.mafterTargetSec;
      const prevFrame = v.dataset.mafterTargetFrame;
      const continues = isSourceContinuousAcrossCut(
        prevSec === undefined ? undefined : Number(prevSec),
        prevFrame === undefined ? undefined : Number(prevFrame),
        targetSec, frame, fps,
      );
      return continues ? -1 : Math.abs(v.currentTime - targetSec);
    });
    if (!el) return null;
    for (const [objectId, tracked] of this.lookaheadVideos) {
      if (tracked === el) {
        this.lookaheadVideos.delete(objectId);
        break;
      }
    }
    return el;
  }

  /** §11.4 preview/bundle — comp 内 video クリップ一覧（先読み warm-up 判定用）。 */
  setVideoLookaheadClips(clips: VideoClipLookaheadInput[] | null): void {
    this.videoLookaheadClips = clips;
    if (!this.previewVideoPlayback) this.clearVideoLookaheadWarmups();
  }

  /**
   * §11.4 このフレームで再利用されずプールに残った `<video>` を pause+mute する（遅延静音）。
   * 退避時に止めないことで同一アセット連結カットの音声を連続させ、本当に離脱した（同一アセットの
   * 入場が無い）要素だけをここで静音する。冪等（既に停止済みは無害）。
   */
  private quiescePooledVideos(): void {
    for (const el of this.videoPool.peekAll()) {
      try {
        el.muted = true;
        if (!el.paused) el.pause();
      } catch {
        /* muted/pause best-effort */
      }
    }
  }

  private getActiveVideoAssetIds(): Set<string> {
    const ids = new Set<string>();
    for (const el of this.root?.querySelectorAll<HTMLVideoElement>("video[data-mafter-video-asset]") ?? []) {
      ids.add(el.dataset.mafterVideoAsset!);
    }
    return ids;
  }

  private teardownVideoElement(el: HTMLVideoElement): void {
    detachPresentedClock(el);
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch {
      /* teardown best-effort */
    }
  }

  /** §11.4 先読み warm-up 要素をプールから除去して破棄（scrub/停止/dispose 用）。 */
  private clearVideoLookaheadWarmups(): void {
    for (const [objectId, el] of this.lookaheadVideos) {
      const assetId = el.dataset.mafterVideoAsset;
      if (assetId) this.videoPool.remove(assetId, el);
      this.teardownVideoElement(el);
      this.lookaheadVideos.delete(objectId);
    }
  }

  /**
   * §11.4 再生中 — in 点が近い upcoming clip 向けに offscreen <video> を生成・prime しプールへ stash。
   * export 経路は previewVideoPlayback=false のため非干渉（INV-2）。
   */
  private scheduleVideoLookaheadWarmup(frame: Frame): void {
    if (!this.previewVideoPlayback || this.exportVideoStep || !this.imageCache) return;
    const clips = this.videoLookaheadClips;
    if (!clips || clips.length === 0) return;
    const fps = this.currentComp?.fps ?? 30;
    const targets = computeVideoLookaheadWarmupTargets(frame, fps, clips, {
      lookaheadFrames: Math.round(fps * LOOKAHEAD_SEC),
      activeAssetIds: this.getActiveVideoAssetIds(),
      loop: this.previewLoop,
    }).slice(0, MAX_LOOKAHEAD_VIDEOS);
    const wanted = new Set(targets.map((t) => t.objectId));

    for (const objectId of [...this.lookaheadVideos.keys()]) {
      if (!wanted.has(objectId)) {
        const el = this.lookaheadVideos.get(objectId);
        if (el) {
          const assetId = el.dataset.mafterVideoAsset;
          if (assetId) this.videoPool.remove(assetId, el);
          this.teardownVideoElement(el);
        }
        this.lookaheadVideos.delete(objectId);
      }
    }

    for (const t of targets) {
      if (t.reason !== "loop" && this.entries.has(t.objectId)) continue;
      if (this.lookaheadVideos.has(t.objectId)) continue;

      const clip = clips.find((c) => c.objectId === t.objectId);
      const quality = normalizeFootageQuality(clip?.footageQuality);
      // §16.2b: 本経路は exportVideoStep===false のときのみ実行される（L547）ので、packed 資産は
      // 常に effectivePackedQuality(previewSelection, { exportStep: false, exportQuality }) と
      // 同じ tier を先読みする（メイン描画側 updateComponentEl と quality が食い違うと、
      // prime した URL が使われずカット到達時に無駄になる。Same as Export Quality 選択時は
      // clip.packedExportQuality と対で解決する）。
      const isPackedAsset = this.imageCache.getPackedAlphaLayout(t.assetId) != null;
      const effQuality = isPackedAsset
        ? effectivePackedQuality(normalizePackedPreviewSelection(clip?.footageQuality), {
            exportStep: false,
            exportQuality: normalizeFootageQuality(clip?.packedExportQuality),
          })
        : quality;
      const src = this.imageCache.getUrlForQuality(t.assetId, effQuality) ?? "";
      if (!src) continue;

      // 使い終わった同じ素材の要素があれば、読み込み直さずに頭出しだけする。
      const warming = new Set(this.lookaheadVideos.values());
      const idle = this.videoPool.acquire(t.assetId, (v) =>
        warming.has(v) || v.getAttribute("src") !== src ? Infinity : Math.abs(v.currentTime - t.targetSec));
      let video: HTMLVideoElement;
      if (idle && !warming.has(idle) && idle.getAttribute("src") === src) {
        video = idle;
      } else {
        if (idle) this.videoPool.stash(t.assetId, idle);
        video = createComponentEl("video") as HTMLVideoElement;
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        video.src = src;
      }
      delete video.dataset.mafterTargetFrame;
      video.dataset.mafterVideoAsset = t.assetId;
      video.dataset.mafterTargetSec = String(t.targetSec);
      video.dataset.mafterLookaheadObjectId = t.objectId;

      this.lookaheadVideos.set(t.objectId, video);
      this.videoPool.stash(t.assetId, video);

      // primed 記録（asset@frame）は使わない: 別の要素が前に頭出し済みでも、この要素はまだ。
      void primeVideoElement(video, t.targetSec, fps).catch(() => {
        /* best-effort */
      });
    }
  }

  private swapVideoForLoopWarmup(
    entry: ObjectEntry,
    childIndex: number,
    props: Record<string, unknown>,
    frame: Frame,
    hostInPoint: number,
    fps: number,
  ): HTMLVideoElement | null {
    const current = entry.children[childIndex];
    if (!(current instanceof HTMLVideoElement)) return null;
    const assetId = typeof props["asset"] === "string" ? props["asset"] : undefined;
    if (!assetId) return null;
    const trimStart = (props["trimStart"] as number | undefined) ?? 0;
    const targetSec = Math.max(0, (frame - hostInPoint) / fps + trimStart / fps);
    const candidate = this.acquireVideoFromPool(assetId, targetSec, frame, fps);
    if (!candidate) return null;
    if (!isVideoReadyAtTarget(candidate, targetSec, fps)) {
      this.videoPool.stash(assetId, candidate);
      const lookaheadObjectId = candidate.dataset.mafterLookaheadObjectId;
      if (lookaheadObjectId) this.lookaheadVideos.set(lookaheadObjectId, candidate);
      return null;
    }

    if (current.parentNode) current.parentNode.replaceChild(candidate, current);
    else entry.contentRoot.appendChild(candidate);
    entry.children[childIndex] = candidate;
    // 次の折り返しで頭出しし直して使う（読み込み直さない）。音は quiescePooledVideos が止める。
    this.videoPool.stash(assetId, current);
    return candidate;
  }

  resize(w: number, h: number): void {
    if (!this.root) return;
    this.root.style.width = `${w}px`;
    this.root.style.height = `${h}px`;
  }

  /** §11.2 export 用: マウントした root 要素を返す。 */
  getRoot(): HTMLElement | null {
    return this.root;
  }

  /** §27.1 raster — 非同期 raster effect 完了を待つ（export 用・INV-2）。トラックマット合成も含む。 */
  async flushRasterEffects(): Promise<void> {
    await Promise.all([
      this.rasterPending.size > 0 ? Promise.all([...this.rasterPending]) : Promise.resolve(),
      this.flushTrackMattes(),
    ]);
  }

  /** §5.4f — canvas applyTrackMatte 合成の完了を待つ。 */
  async flushTrackMattes(): Promise<void> {
    if (this.trackMattePending.size === 0) return;
    await Promise.all([...this.trackMattePending]);
  }

  /**
   * §5.4f 正準: fill / matte をラスタ → applyTrackMatte → result canvas。
   * 画面上は result のみ表示（fillInner / matte は visibility:hidden）。
   */
  private scheduleTrackMatteCompose(
    obj: ResolvedObject,
    entry: ObjectEntry,
    frame: Frame,
    compW: number,
    compH: number,
  ): void {
    if (!obj.trackMatte) return;
    const fillInner = entry.contentRoot;
    const matteId = this.trackMattePairByFillId.get(obj.id);
    const matteEl = matteId ? (this.entries.get(matteId)?.div ?? null) : null;
    const mode = obj.trackMatte.mode;
    const result = ensureTrackMatteResultCanvas(entry.div, compW, compH);

    const perspective = this.root?.style.perspective ?? "";
    const perspectiveOrigin = this.root?.style.perspectiveOrigin || "50% 50%";
    const runKey = `${obj.id}|${matteId ?? ""}|${mode}|${frame}|g${++this.trackMatteGeneration}`;
    const root=this.root;
    const current=()=>this.root===root&&this.entries.get(obj.id)===entry&&this.trackMatteSigByFillId.get(obj.id)===runKey;
    this.trackMatteSigByFillId.set(obj.id, runKey);

    const work = (async () => {
      try {
        await composeTrackMatteToCanvas(
          fillInner,
          matteEl,
          mode,
          compW,
          compH,
          result,
          perspective,
          perspectiveOrigin,
          current,
        );
        // 古いフレームの完了が新しい結果を上書きしない
        if (!current()) return;
        hideTrackMatteSources(fillInner, matteEl);
      } catch (err) {
        console.warn("[trackMatte] compose failed", obj.id, err);
      }
    })();

    this.trackMattePending.add(work);
    void work.finally(() => {
      this.trackMattePending.delete(work);
    });
  }

  /**
   * 各 video が export の目標時刻に乗っているか。`waitForVideoFrame` は best-effort で、
   * timeout すると前の位置のまま合成されてしまう。返ってきた画素が正しいかは呼び出し側でしか
   * 判定できないため、位置ズレを検出する手段を出す。
   */
  videosAtExportTarget(fps: number): boolean {
    if (!this.root) return true;
    const tolerance = 1 / Math.max(1, fps) + 1e-3;
    for (const video of this.root.querySelectorAll("video")) {
      const raw = video.getAttribute(EXPORT_VIDEO_TARGET_ATTR);
      if (raw === null || raw === "") continue;
      // A layer whose asset never resolved to a URL has no source at all. It can never reach any
      // target, so treat it as a failure rather than waiting out the decode budget on it.
      if (!video.getAttribute("src")) return false;
      const target = clampToMediaEnd(Number(raw), video.duration, fps);
      if (!Number.isFinite(target)) continue;
      if (Math.abs(video.currentTime - target) > tolerance) return false;
      // currentTime だけでは足りない: seek は反映されているのに復号済みフレームがまだ無い状態
      // （readyState < HAVE_CURRENT_DATA）では、その video は空として合成される。実際 swarm の
      // ブロックは「時刻は正しいが中身が無い」フレームを返していた。
      if (video.readyState < 2) return false;
    }
    return true;
  }

  /**
   * 描画中の video 要素数。`videosAtExportTarget` は「1 本も無い」を「全部そろっている」と
   * 区別できないため、フッテージを持つ comp のはずなのに 0 本という状態を呼び出し側が
   * 検出できるようにする。
   */
  videoElementCount(): number {
    return this.root ? this.root.querySelectorAll("video").length : 0;
  }

  /**
   * 各 video の実測状態。"届かなかった" が「遅い」なのか「そもそも読み込めていない」なのかは
   * currentTime / readyState / videoWidth を並べないと区別できず、失敗したのが別マシンの
   * ワーカーだと後から調べる手段が無い。エラーに載せて持ち帰るための一行表現。
   */
  describeExportVideos(): string {
    if (!this.root) return "no root";
    const videos = [...this.root.querySelectorAll("video")];
    if (videos.length === 0) return "no video elements";
    return videos.map((video, index) => {
      const raw = video.getAttribute(EXPORT_VIDEO_TARGET_ATTR);
      // src の種類（blob: / http: / 空）と buffered の有無まで出す。"読み込めていない" の原因は
      // 遅さではなく「何を読ませているか」であることがあり、別マシンでは後から確認できない。
      const src = video.currentSrc || video.getAttribute("src") || "";
      return `#${index} target=${raw ?? "-"} at=${video.currentTime.toFixed(3)}`
        + ` ready=${video.readyState} net=${video.networkState}`
        + ` size=${video.videoWidth}x${video.videoHeight} seeking=${video.seeking}`
        + ` err=${video.error?.code ?? "-"}`
        + ` src=${src ? src.slice(0, 12) : "(none)"} len=${src.length}`
        + ` buffered=${video.buffered.length} preload=${video.preload}`
        + ` asset=${video.dataset.mafterVideoAsset ?? "-"}`;
    }).join(" | ");
  }

  /** export 前に video seek / decode 完了を待つ（foreignObject は video を描けない）。 */
  async flushVideoFrames(timeoutMs?: number, scope: HTMLElement | null = this.root): Promise<void> {
    if (!scope) return;
    const videos = [...scope.querySelectorAll("video")];
    if (videos.length === 0) return;
    await Promise.all(videos.map((v) => {
      const raw = v.getAttribute(EXPORT_VIDEO_TARGET_ATTR);
      const target = raw !== null && raw !== "" ? Number(raw) : undefined;
      return waitForVideoFrame(v, Number.isFinite(target) ? target : undefined, timeoutMs);
    }));
    for (const v of videos) {
      if (v.classList.contains(SPLIT_ALPHA_VIDEO_CLASS)) continue;
      if (findSplitAlphaVideo(v)) {
        // ensureSplitAlphaCompanion は既存要素があれば作成せず引き当てるだけ（冪等）。
        // GL compositor のキャッシュ・broken 判定込みで companion を再取得する。
        const companion = ensureSplitAlphaCompanion(v);
        compositeSplitAlpha(v, companion.alphaVideo, companion.canvas, companion.maskScratch);
        continue;
      }
      const assetId = v.dataset.mafterVideoAsset;
      const packedLayout = assetId ? this.imageCache?.getPackedAlphaLayout(assetId) ?? null : null;
      if (packedLayout) {
        const companion = ensurePackedAlphaCompanion(v);
        compositePackedAlpha(v, companion.canvas, companion.maskScratch, packedLayout);
      }
    }
  }

  /**
   * §11.5.2 declick を renderGate から独立させるための軽量音声適用（bundle 専用）。
   * resolveVideoGainForFrame は transform/effect/DOM に触れないため、adaptiveRenderBudget が
   * 視覚描画を間引いているフレームでも毎フレーム呼べるコストで、ループ継ぎ目の fade-out/in が
   * video.volume に確実に反映される（renderFrame() 呼び出しの有無と無関係）。マウント済み要素
   * だけを更新し、要素の生成・破棄・seek・muted 制御には一切触れない（それらは renderFrame の
   * 責務のまま）。
   */
  applyAudioForFrame(comp: TimelineComposition, frame: Frame, evaluator?: ExpressionEvaluator): void {
    if (!this.root) return;
    const gains = resolveVideoGainForFrame(comp, frame, evaluator);
    if (gains.size === 0) return;
    this.forEachVideoElement((video, objectId) => {
      const gain = gains.get(objectId);
      if (gain === undefined) return;
      video.volume = gain;
    });
  }

  /** §11.4 preview/bundle warm-up — マウント済み video 要素を列挙（ネスト comp 内も含む）。 */
  forEachVideoElement(cb: (video: HTMLVideoElement, objectId: string) => void): void {
    if (!this.root) return;
    for (const v of this.root.querySelectorAll("video")) {
      if (v.classList.contains(SPLIT_ALPHA_VIDEO_CLASS)) continue;
      const host = (v as HTMLElement).closest("[data-object-id]") as HTMLElement | null;
      cb(v, host?.dataset.objectId ?? "");
    }
  }

  /**
   * §11.4 preview/bundle warm-up — 現 DOM 上の各 video を dataset の target 時刻へ prime する。
   * export 経路（exportStep + waitForVideoFrame の決定論 seek/present）とは無関係（INV-2 非干渉）。
   * primed は videoWarmupCache に記録し再 prime を去重。全 video 成功で true。
   */
  async primeMountedVideos(fps: number, timeoutMs?: number): Promise<boolean> {
    if (!this.root) return true;
    const targets: VideoPrimeTarget[] = [];
    this.forEachVideoElement((video) => {
      const assetId = video.dataset.mafterVideoAsset;
      const rawT = video.dataset.mafterTargetSec;
      if (!assetId || rawT === undefined) return;
      const targetSec = Number(rawT);
      if (!Number.isFinite(targetSec)) return;
      targets.push({
        assetId,
        targetSec,
        fps,
        prime: () => primeVideoElement(video, targetSec, fps, timeoutMs),
      });
      const alpha = findSplitAlphaVideo(video);
      if (alpha) {
        targets.push({
          assetId: `${assetId}:alpha`,
          targetSec,
          fps,
          prime: () => primeVideoElement(alpha, targetSec, fps, timeoutMs),
        });
      }
    });
    return ensureVideosPrimed(targets);
  }

  /** §11.4 — 現 DOM 上の全 video が現フレームで warm-up 済みか（play gate スキップ判定）。 */
  areMountedVideosPrimed(fps: number): boolean {
    if (!this.root) return true;
    let allPrimed = true;
    this.forEachVideoElement((video) => {
      const assetId = video.dataset.mafterVideoAsset;
      const rawT = video.dataset.mafterTargetSec;
      if (!assetId || rawT === undefined) return;
      const targetSec = Number(rawT);
      if (!Number.isFinite(targetSec)) return;
      if (!peekVideoPrimed(assetId, targetSec, fps)) allPrimed = false;
    });
    return allPrimed;
  }

  /**
   * §11.4 Play 直前 barrier — primed キャッシュを信用せず、実要素を現 target へ seek+ready。
   * 既に半フレーム以内かつ data ready なら pause/seek しない（毎 Play の音声ブリップ防止）。
   * lookahead 要素は root 外のため対象外。
   */
  async syncMountedVideosForPlay(fps: number, timeoutMs?: number): Promise<boolean> {
    if (!this.root) return true;
    const jobs: Promise<boolean>[] = [];
    this.forEachVideoElement((video) => {
      const rawT = video.dataset.mafterTargetSec;
      if (rawT === undefined) return;
      const targetSec = Number(rawT);
      if (!Number.isFinite(targetSec)) return;
      if (isVideoReadyAtTarget(video, targetSec, fps)) return;
      jobs.push(primeVideoElement(video, targetSec, fps, timeoutMs));
      const alpha = findSplitAlphaVideo(video);
      if (alpha && !isVideoReadyAtTarget(alpha, targetSec, fps)) {
        jobs.push(primeVideoElement(alpha, targetSec, fps, timeoutMs));
      }
    });
    if (jobs.length === 0) return true;
    const results = await Promise.all(jobs);
    return results.every(Boolean);
  }

  /**
   * §11.4 playback hold 用 — マウント済み表示中 video の target / currentTime を列挙。
   * lookahead（root 外）は含まれない。適格判定は playbackVideoSync 側。
   */
  sampleMountedVideoClocks(): VideoClockSample[] {
    const samples: VideoClockSample[] = [];
    const pushSample = (video: HTMLVideoElement, role: "primary" | "companion"): void => {
      const rawT = video.dataset.mafterTargetSec;
      if (rawT === undefined) return;
      const targetSec = Number(rawT);
      if (!Number.isFinite(targetSec)) return;
      const duration = Number(video.duration);
      // seek 中の currentTime は「行き先」で、絵はまだ出ていない。遅れとして数える。
      samples.push({
        targetSec,
        currentTimeSec: video.seeking ? targetSec - 1 : video.currentTime,
        presentedSec: video.seeking ? undefined : getPresentedMediaTimeSec(video) ?? undefined,
        paused: video.paused,
        ended: video.ended,
        error: video.error !== null,
        duration: Number.isFinite(duration) ? duration : Number.POSITIVE_INFINITY,
        role,
      });
    };
    this.forEachVideoElement((video) => {
      pushSample(video, "primary");
      // §16.2 split alpha: color と alpha は独立デコード（ビットレート差が大きい）ので個別に
      // サンプルするが、companion（見えない mask ストリーム）は role: "companion" として区別する。
      // comp 全体の holdTimeline 判定（呼び出し側で primary のみに絞る）からは除外し、
      // per-element の resync（syncVideoElementTime）にのみ委ねる。
      const alpha = findSplitAlphaVideo(video);
      if (alpha) pushSample(alpha, "companion");
    });
    return samples;
  }

  private trackRasterWork(work: Promise<void>): void {
    const tracked = work.finally(() => { this.rasterPending.delete(tracked); });
    this.rasterPending.add(tracked);
  }

  dispose(): void {
    this.pauseAllVideos();
    this.clearVideoLookaheadWarmups();
    // §11.4 プールに退避した <video> も明示破棄（src 解放・リーク防止）。
    for (const el of this.videoPool.drain()) {
      this.teardownVideoElement(el);
    }
    if (this.root) {
      this.releaseAlphaGlCompositorsUnder(this.root);
      this.root.remove();
      this.root = null;
    }
    for (const entry of this.entries.values()) this.releaseResidentLease(entry);
    this.entries.clear();
    nestedResidentWarmCache.invalidateOwner(this.nestedOwnerId);
    this.currentComp = null;
    this.lastRenderedFrame = null;
  }

  private pauseAllVideos(): void {
    for (const entry of this.entries.values()) {
      for (const el of entry.children) {
        if (el instanceof HTMLVideoElement) {
          // §11.4 停止時はミュートも戻す（次のスクラブ前の音漏れ防止）。
          try {
            el.playbackRate = 1;
            el.muted = true;
          } catch {
            /* muted best-effort */
          }
          if (!el.paused) {
            try {
              el.pause();
            } catch {
              /* pause best-effort */
            }
          }
        }
      }
    }
    // §11.4 プールに退避した（再生継続中かもしれない）<video> も停止・静音する。
    this.quiescePooledVideos();
  }

  private applyObject(
    entry: ObjectEntry,
    obj: ResolvedObject,
    frame: Frame,
    compW = this.currentComp?.width ?? 0,
    compH = this.currentComp?.height ?? 0,
    loopWrapFrame = false,
  ): void {
    // §6.5b/§5.4b 3D 層（threeD）のみカメラ view を per-object で焼く（root perspective を受けて
    // dolly/zoom が効く）。2D 層は素の worldTransform = カメラ免除（AE 準拠, z=0 で perspective 無歪み）。
    const xform = objectWorldTransformWithCamera(this.cameraPre, obj);
    const opacity = this.geom3dPlan.bakedOpacity.has(obj.id) || shouldForceOpaqueForDither(obj.effects, obj.opacity)
      ? "1"
      : String(obj.opacity);

    if (obj.isTrackMatteSource) {
      // §5.4f: fillHost 内に置きキャプチャ専用（画面には出さない）。
      entry.contentRoot = entry.div;
      entry.blendMode = "normal";
      applyMatteSourceLayout(entry.div, mat4ToCss(xform), Number(opacity));
      // WP-4: このモードでは通常経路の style を書かない。通常経路へ戻った初回に必ず
      // 書き直させるため last-value を無効化する（古い transform/opacity 残留防止）。
      entry.lastTransform = null;
      entry.lastOpacity = null;
    } else if (obj.trackMatte) {
      // §5.4f: full-comp host + inner + result canvas（正準 = applyTrackMatte）。
      const inner = ensureTrackMatteFillStructure(entry.div, compW, compH);
      entry.contentRoot = inner;
      inner.style.transform = mat4ToCss(xform);
      inner.style.opacity = opacity;
      entry.div.style.opacity = "1";
      entry.div.style.zIndex = String(Math.round(obj.zOrder * BASE_Z));
      this.applyBlendMode(entry, obj.blendMode);
      markTrackMatteFillHost(entry.div, obj.id);
      ensureTrackMatteResultCanvas(entry.div, compW, compH);
      // WP-4: 同上。entry.div.style.transform 自体はこの分岐で書かないが、opacity は
      // 通常経路と異なる値（"1"）を書くため last-value を無効化する。
      entry.lastTransform = null;
      entry.lastOpacity = null;
    } else {
      entry.contentRoot = entry.div;
      // §5.4f 後始末を先に行う（matte source 用の zIndex 等を消してから現在値を設定する。
      // 逆順だと clearMatteSourceStyle の zIndex="" が直後の設定を上書きしてしまう）。
      clearTrackMatteFillHost(entry.div);
      clearMatteSourceStyle(entry.div);
      // WP-4: 同値なら書かない（値の計算式は不変・出力は等価。同値 style 代入による
      // invalidation/compositor 再判定コストを避ける）。
      const tf = mat4ToCss(xform);
      if (tf !== entry.lastTransform) {
        entry.div.style.transform = tf;
        entry.lastTransform = tf;
      }
      if (opacity !== entry.lastOpacity) {
        entry.div.style.opacity = opacity;
        entry.lastOpacity = opacity;
      }
      // zIndex は毎フレーム無条件で書く。直前の clearMatteSourceStyle が zIndex="" に
      // リセットするため（filter と同様・上の §5.4f コメント参照）、last-value でスキップすると
      // zIndex が auto のまま戻らず paint 順が壊れる（調整レイヤーの backdrop から下位が逃げる）。
      entry.div.style.zIndex = String(Math.round(obj.zOrder * BASE_Z));
      this.applyBlendMode(entry, obj.blendMode);
      this.trackMatteSigByFillId.delete(obj.id);
      // host 構造から通常へ戻るとき inner を畳む（マット子は先に外へ）
      const inner = entry.div.querySelector(":scope > [data-track-matte-inner]") as HTMLDivElement | null;
      if (inner) {
        for (const child of [...entry.div.children]) {
          if (child instanceof HTMLElement && child.dataset.objectId && this.root) {
            this.root.appendChild(child);
            clearMatteSourceStyle(child);
            showTrackMatteSourcesForTeardown(inner, child);
          }
        }
        showTrackMatteSourcesForTeardown(inner, null);
        while (inner.firstChild) entry.div.appendChild(inner.firstChild);
        inner.remove();
        entry.contentRoot = entry.div;
        entry.div.style.isolation = "";
      }
    }

    if (obj.isAdjustment) {
      const w = compW;
      const h = compH;
      entry.div.style.width = `${w}px`;
      entry.div.style.height = `${h}px`;
      entry.div.style.background = "transparent";
      entry.div.style.pointerEvents = "none";
    } else if (!obj.trackMatte && !obj.isTrackMatteSource) {
      entry.div.style.width = "";
      entry.div.style.height = "";
      entry.div.style.background = "";
    }

    const contentRoot = entry.contentRoot;
    const sig = obj.components.map((c) => c.type).join("|");
    // §11.4 このフレームで entry の子要素を作り直した＝カット境界（プールから別クリップ用に
    // <video> を再取得した可能性がある）。video の resync を半フレーム精度に強制する合図として使う。
    const childrenRebuilt = sig !== entry.childSig;
    if (childrenRebuilt) {
      // html comp が含まれていた場合は player のエントリも解放してから作り直す
      if (entry.childSig.split("|").includes("html")) {
        this.htmlPlayer?.unmountObject(obj.id);
      }
      // 構造が変わった: 子を作り直す（svgRoot は host に残す）
      const svgRoot = entry.svgRoot;
      for (const child of [...contentRoot.childNodes]) {
        if (child !== svgRoot) child.parentNode?.removeChild(child);
      }
      if (svgRoot && svgRoot.parentElement !== entry.div) {
        entry.div.appendChild(svgRoot);
      }
      entry.children = obj.components.map((c) => {
        // §11.4 video は同一アセットの decode 済み要素をプールから再利用（境界の空フレーム回避）。
        const assetId = c.type === "video" ? (c.props["asset"] as string | undefined) : undefined;
        const el =
          assetId && assetId !== ""
            ? (this.acquireVideoFromPool(
                assetId,
                (frame - ((c.props["_hostInPoint"] as number | undefined) ?? 0)
                  + ((c.props["trimStart"] as number | undefined) ?? 0)) / (this.currentComp?.fps ?? 30),
                frame,
                this.currentComp?.fps ?? 30,
              ) ?? createComponentEl("video"))
            : createComponentEl(c.type);
        contentRoot.appendChild(el);
        return el;
      });
      entry.childSig = sig;
    }

    // props を in-place で更新（<img> src は変化時のみ → 再読込しない）
    obj.components.forEach((c, i) => {
      let el = entry.children[i];
      let forceSeek = childrenRebuilt;
      if (el) {
        const hostInPoint = (c.props["_hostInPoint"] as number | undefined) ?? 0;
        const fps = this.currentComp?.fps ?? 30;
        if (loopWrapFrame && c.type === "video" && el instanceof HTMLVideoElement) {
          const swapped = this.swapVideoForLoopWarmup(entry, i, c.props, frame, hostInPoint, fps);
          if (swapped) el = swapped;
          forceSeek = true;
        }
        const persistentlyMuted = this.persistentlyMutedVideoIds?.has(obj.id) ?? false;
        const geom3dCamera = this.geom3dContext(this.geom3dPlan, obj, this.cameraPre, this.cameraFov, compW, compH);
        updateComponentEl(el, c.type, c.props, this.frameTextQuality, this.fontCache, this.imageCache, frame, hostInPoint, fps, this.previewVideoPlayback, this.exportVideoStep, forceSeek, this.muteVideoPlayback, this.timelineRunsFree, persistentlyMuted, geom3dCamera);
      }

      // Plugin component: registry から ComponentDef.render を呼ぶ（組み込み型は未登録でスキップ）
      if (el) {
        const pluginDef = globalPluginRegistry.getComponentDef(c.type);
        if (pluginDef) {
          pluginDef.render({
            el,
            props: c.props as Record<string, unknown>,
            frame,
            width: this.currentComp?.width ?? 0,
            height: this.currentComp?.height ?? 0,
          });
        }
      }

      // §23 comp: 子 timeline comp をコンテナ div にネスト描画
      if (c.type === "comp" && el) {
        const compId = (c.props["compId"] as string | undefined) ?? "";
        const childComp = this.pendingTimelineComps?.get(compId);
        if (childComp) {
          const inPoint = (c.props["_inPoint"] as number) ?? 0;
          const trimStart = (c.props["trimStart"] as number) ?? 0;
          const parentFps = (c.props["_parentFps"] as number) ?? childComp.fps;
          const childFrame = compChildFrame(frame, inPoint, trimStart, childComp.duration, parentFps, childComp.fps);
          this.renderNestedComp(el, childComp, childFrame, 1);
        }
      }

      // html comp: HtmlCompPlayer に mount/render を委譲
      if (c.type === "html" && this.htmlPlayer && el) {
        const compId = (c.props["compId"] as string | undefined) ?? "";
        if (compId) {
          // HtmlComposition を currentComp から探す（timeline comp 内の html component 用）
          // currentComp は TimelineComposition。html comp meta は Project から別途渡される。
          // ここでは player.mountObject / renderObject を呼ぶのみ。
          // inPoint は ResolvedObject には含まれないため props から取る（fallback=0）。
          const inPoint = (c.props["inPoint"] as number | undefined) ?? 0;
          const fps = (this.currentComp?.fps) ?? 30;
          const htmlComp: HtmlComposition | null =
            this.pendingHtmlComps?.get(compId) ?? null;
          if (htmlComp) {
            // host div に comp 寸法を与える（Shadow DOM は 100% で追従する）。
            el.style.width = `${htmlComp.width}px`;
            el.style.height = `${htmlComp.height}px`;
            this.htmlPlayer.mountObject(obj.id, compId, el);
            this.htmlPlayer.renderObject(
              obj.id,
              compId,
              frame,
              inPoint,
              fps,
              htmlComp,
              c.props as Record<string, unknown>,
            );
          }
        }
      }
    });

    // effects は子要素のサイズ確定後に適用する（マスク/displacement map を
    // レイヤーの実寸に合わせるため offsetWidth/Height を測る・§27.1）。
    this.applyEffects(entry, obj, frame);

  }

  /**
   * §5.4d 描画モードを CSS に反映する（16 種は mix-blend-mode、normal はクリア）。
   */
  private applyBlendMode(entry: ObjectEntry, blend: BlendMode): void {
    entry.blendMode = blend;
    // マット源は destination-in/out を持つので layer blendMode を載せない。
    if (entry.isTrackMatteSource) return;
    setBlendModeStyle(entry.div, blend);
  }

  /** §5.4d capture — comp 内に CSS mix-blend を持つレイヤーがあるか（Canvas 合成要否判定）。 */
  hasCssBlendLayers(): boolean {
    for (const entry of this.entries.values()) {
      if (isCssBlendMode(entry.blendMode)) return true;
    }
    return false;
  }

  /** §5.4d capture — z 順（昇順）のレイヤー div と描画モードを返す。Canvas 合成用。マット源は除外。 */
  getCompositeLayers(): { div: HTMLElement; blendMode: BlendMode }[] {
    const layers = [...this.entries.values()]
      .filter((e) => !e.isTrackMatteSource)
      .map((e) => ({
        div: e.div as HTMLElement,
        blendMode: e.blendMode,
        z: Number(e.div.style.zIndex) || 0,
      }));
    layers.sort((a, b) => a.z - b.z);
    return layers.map(({ div, blendMode }) => ({ div, blendMode }));
  }

  /** §27.4 — 現フレームに調整レイヤーが 1 つでもあるか（exportComposite の経路選択用）。 */
  hasAdjustmentLayers(): boolean {
    for (const e of this.entries.values()) if (e.isAdjustment) return true;
    return false;
  }

  /** §23.3d — 現フレームに「再帰合成が必要なネスト comp」があるか（exportComposite の経路選択用）。 */
  hasNestedComposite(): boolean {
    return this.frameHasNestedComposite;
  }

  /**
   * §6.5b / §28 — 現フレームに threeD レイヤーがあるか。
   * root 一括 foreignObject capture（高速経路）は 3D 層を潰すため、true のときは
   * exportComposite の per-layer perspective capture を使う。
   */
  hasThreeDContent(): boolean {
    for (const e of this.entries.values()) {
      if (e.threeD && !e.isAdjustment) return true;
    }
    return false;
  }

  /** §27.4.1 — exportComposite 用の z 昇順レイヤ列。調整レイヤーは effect chain 付き。マット源は除外。 */
  getExportLayers(): ExportLayer[] {
    const layers = [...this.entries.values()]
      .filter((e) => !e.isTrackMatteSource)
      .map((e) => ({
        div: e.div as HTMLElement,
        blendMode: e.blendMode,
        isAdjustment: e.isAdjustment,
        exportChain: e.isAdjustment ? e.exportChain : null,
        captureCacheKey: layerCaptureCacheKeyWithResources(e.div, e.captureCacheKey),
        directVideoCapture: directVideoCaptureWithElement(e),
        directSolidCapture: e.directSolidCapture,
        directImageCapture: directImageCaptureWithElement(e),
        directTextCapture: directTextCapture(e),
        residentLayer: this.residentExportLayer(e),
        nestedResidentCandidate: this.exportCompositeMode && e.childSig === "comp" && !e.threeD && !e.hasTrackMatte
          && !e.isTrackMatteSource && !e.rasterCanvas && !e.contentHidden && !e.suppressedForAdjustment,
        z: Number(e.div.style.zIndex) || 0,
      }));
    layers.sort((a, b) => a.z - b.z);
    return layers.map(({ div, blendMode, isAdjustment, exportChain, captureCacheKey, directVideoCapture, directSolidCapture, directImageCapture, directTextCapture, residentLayer, nestedResidentCandidate }) => ({
      div,
      blendMode,
      isAdjustment,
      exportChain,
      captureCacheKey,
      directVideoCapture,
      directSolidCapture,
      directImageCapture,
      directTextCapture,
      residentLayer,
      nestedResidentCandidate,
    }));
  }

  private residentExportLayer(entry: ObjectEntry): ExportLayer["residentLayer"] {
    const flags = globalThis as { __mafterResidentExport?: unknown; __mafterWebGpuCompositor?: unknown };
    const enabled = flags.__mafterResidentExport === true && flags.__mafterWebGpuCompositor !== true;
    const comp = this.currentComp;
    if (!enabled || !this.exportCompositeMode || !comp || !entry.residentLease || !entry.rasterCanvas
      || entry.rasterCompletedKey !== entry.rasterRunKey || !entry.contentHidden
      || entry.div.parentElement !== this.root || entry.threeD || entry.hasTrackMatte || entry.isTrackMatteSource
      || entry.isAdjustment || entry.blendMode !== "normal"
      || entry.div.style.filter || entry.div.style.backdropFilter || entry.suppressedForAdjustment) return null;
    try {
      const m = new DOMMatrixReadOnly(entry.div.style.transform);
      const opacity = Number(entry.div.style.opacity || "1");
      if (m.m13 !== 0 || m.m14 !== 0 || m.m23 !== 0 || m.m24 !== 0
        || m.m31 !== 0 || m.m32 !== 0 || m.m33 !== 1 || m.m34 !== 0 || m.m43 !== 0 || m.m44 !== 1
        || ![m.m11,m.m12,m.m21,m.m22,m.m41,m.m42,opacity].every(Number.isFinite)
        || opacity < 0 || opacity > 1
        // C2b: rotated edges exceeded the pixel gate; minification is not validated.
        || m.m12 !== 0 || m.m21 !== 0 || Math.abs(m.m11) < 1 || Math.abs(m.m22) < 1) return null;
      return {lease:entry.residentLease,snapshot:entry.rasterCanvas,x:m.m41,y:m.m42,
        matrix:[m.m11,m.m12,0,0,m.m21,m.m22,0,0,0,0,1,0,m.m41,m.m42,0,1],opacity,
        compWidth:comp.width,compHeight:comp.height};
    } catch { return null; }
  }

  /** §27.1/§27.4 — effects を filter / backdrop-filter / raster として適用。 */
  private applyEffects(entry: ObjectEntry, obj: ResolvedObject, frame: Frame): void {
    const effects = obj.effects ?? [];
    const fxSig = effects
      .map((e) => `${e.type}:${e.enabled ? 1 : 0}:${JSON.stringify(e.props)}`)
      .join("|");
    const compW = this.currentComp?.width ?? 0;
    const compH = this.currentComp?.height ?? 0;
    let layerW = 0;
    let layerH = 0;
    for (const child of entry.children) {
      layerW = Math.max(layerW, child.offsetWidth);
      layerH = Math.max(layerH, child.offsetHeight);
    }
    const layerOpacity = obj.opacity;
    const ctx = obj.isAdjustment
      ? { width: compW, height: compH, frame, layerOpacity, renderScale: this.renderScale }
      : {
          width: layerW || entry.div.offsetWidth || compW,
          height: layerH || entry.div.offsetHeight || compH,
          frame,
          layerOpacity,
          renderScale: this.renderScale,
        };

    const chain = resolveEffectChain(effects, ctx, `fx-${obj.id}`);
    const { preTokens, postTokens, preSvgFilters, postSvgFilters, rasterChain } = chain;
    entry.fxLayerW = Math.max(1, Math.round(ctx.width));
    entry.fxLayerH = Math.max(1, Math.round(ctx.height));
    entry.fxMaxDisplaceScale = chain.fxMaxDisplaceScale;
    entry.fxUseBackdropDisplace = obj.isAdjustment === true && chain.hasDisplacementFx;

    if (chain.hasDisplacementFx && !obj.isAdjustment) {
      entry.div.style.width = `${entry.fxLayerW}px`;
      entry.div.style.height = `${entry.fxLayerH}px`;
      entry.div.style.overflow = this.compHasAdjustmentDisplace ? "hidden" : "visible";
    } else if (!obj.isAdjustment) {
      entry.div.style.overflow = "";
    }

    if (fxSig !== entry.fxSig) {
      if (entry.svgRoot) {
        entry.svgRoot.remove();
        entry.svgRoot = null;
      }
      entry.fxSig = fxSig;
      entry.svgFiltersKey = null;
      entry.rasterCompletedKey = null;
    }

    // §27.4 export — オフDOM コンポジタ（exportComposite.ts）が背面 master へ焼くための解決済み chain を保存。
    entry.isAdjustment = obj.isAdjustment === true;
    if (obj.isAdjustment) {
      entry.exportChain = {
        preFilterStr: preTokens.join(" "),
        preSvgFilters,
        preFilterEffects: chain.preFilterEffects,
        postFilterStr: postTokens.join(" "),
        postSvgFilters,
        postFilterEffects: chain.postFilterEffects,
        rasterChain,
        region: {
          fxLayerW: entry.fxLayerW,
          fxLayerH: entry.fxLayerH,
          fxMaxDisplaceScale: entry.fxMaxDisplaceScale,
          fxUseBackdropDisplace: entry.fxUseBackdropDisplace,
        },
        frame: ctx.frame,
      };
      if (this.exportCompositeMode) {
        // 調整合成は exportComposite が master 上で行う。live DOM に overlay/suppression/backdrop を残さない。
        this.invalidateRasterRequest(entry);
        this.clearRasterOverlay(entry);
        this.restoreAdjustmentSuppression(obj.id);
        this.applyFilterTokens(entry, obj, [], []);
        return;
      }
    } else {
      entry.exportChain = null;
    }

    const allTokens = [...preTokens, ...postTokens];
    // §27.4: Raster調整は live effect（blur/tint/wipe）も背面 capture で焼く。
    // mosaicLite は direct foreignObject capture が空白化するため、export composite の
    // 通常レイヤーだけ同じ SVG filter を焼いてから合成する。
    const forceMosaicLiteExportCapture =
      this.exportCompositeMode &&
      obj.isAdjustment !== true &&
      effects.some((effect) => effect.enabled && effect.type === "mosaicLite");
    const displaceCapture = allTokens.length > 0 && (forceMosaicLiteExportCapture || this.needsDisplaceCapture(obj));

    if (rasterChain.length === 0 && !displaceCapture) {
      this.invalidateRasterRequest(entry);
      this.clearRasterOverlay(entry);
      if (obj.isAdjustment) this.restoreAdjustmentSuppression(obj.id);
      this.applyFilterTokens(entry, obj, allTokens, [...preSvgFilters, ...postSvgFilters]);
      return;
    }

    if (obj.isAdjustment) {
      // 背面の中身が変わっても焼き直せるよう、描画のたびに実行する。
      const current = this.beginRasterRequest(entry, obj.id, `${fxSig}|f${frame}`);
      const liveFallback = () => this.applyFilterTokens(entry, obj, allTokens, [...preSvgFilters, ...postSvgFilters]);
      this.runLatestRaster(entry, () => this.runAdjustmentPipeline(entry, obj, liveFallback, current));
      return;
    }

    // 変位・レンズは post も含めて画素へ焼く。それ以外の raster の後段は従来どおり CSS filter で重ねる。
    const bakePost = displaceCapture;
    const presentation = { filter: bakePost ? "" : postTokens.join(" "), svgFilters: bakePost ? [] : postSvgFilters };
    const resident = (globalThis as { __mafterResidentLayer?: unknown }).__mafterResidentLayer === true;
    const contentKey = [
      fxSig, `${entry.fxLayerW}x${entry.fxLayerH}`, this.nestedResourceEpoch, this.frameTextQuality,
      layerOpacity, JSON.stringify(obj.components),
    ].join("|");
    const retainResident = resident && this.exportCompositeMode && (globalThis as { __mafterResidentExport?: unknown }).__mafterResidentExport === true;
    const webGpuRaster = this.webGpuSorterLayerEligible(chain,bakePost);
    const rasterRunKey = `${contentKey}|wgRaster${webGpuRaster}|mode${this.nestedModeEpoch}|resident${resident}|direct${retainResident}|f${frame}`;
    if (entry.rasterRunKey === rasterRunKey && entry.rasterPendingCurrent?.()) return;
    const current = this.beginRasterRequest(entry, obj.id, rasterRunKey);
    if (entry.rasterCompletedKey === rasterRunKey && entry.rasterCanvas) {
      entry.rasterPendingCurrent = null;
      entry.rasterQueued = null;
      this.finalizeRasterPresentation(entry, obj, presentation.filter, presentation.svgFilters);
      return;
    }
    if (rasterChain.length > 0 && !entry.rasterCanvas) this.applyFilterTokens(entry, obj, preTokens, preSvgFilters);
    this.runLatestRaster(entry, async () => {
      try {
        await this.runLayerRasterPipeline(entry, obj, ctx, chain, bakePost, presentation, contentKey, rasterRunKey, current, resident, retainResident);
      } finally {
        if (entry.rasterPendingCurrent === current) entry.rasterPendingCurrent = null;
      }
    });
  }

  private invalidateRasterRequest(entry: ObjectEntry): void {
    this.releaseResidentLease(entry);
    entry.rasterRequest.invalidate();
    entry.rasterRunKey = "";
    entry.rasterQueued = null;
    entry.rasterPendingCurrent = null;
  }

  private beginRasterRequest(entry: ObjectEntry, id: string, key: string): () => boolean {
    if (entry.rasterRunKey !== key) this.releaseResidentLease(entry);
    const generation = entry.rasterRequest.begin(key);
    const root = this.root;
    const resourceEpoch = this.nestedResourceEpoch;
    const modeEpoch = this.nestedModeEpoch;
    entry.rasterRunKey = key;
    const current = () => root !== null && this.root === root && this.entries.get(id) === entry
      && this.nestedResourceEpoch === resourceEpoch && this.nestedModeEpoch === modeEpoch
      && entry.rasterRequest.isCurrent(key, generation);
    entry.rasterPendingCurrent = current;
    return current;
  }

  /** 変位・レンズを画素へ焼く経路に載せるか。トラックマットの塗りは host 構造があるためレンズだけ live のまま。 */
  private needsDisplaceCapture(obj: ResolvedObject): boolean {
    return needsSvgDisplaceCapture({
      isAdjustment: obj.isAdjustment,
      adjustmentMode: obj.adjustmentMode,
      forceAdjustmentRaster: this.forceAdjustmentRaster,
      hasTrackMatte: obj.trackMatte !== undefined,
      effects: obj.effects,
      hasLiveFilterTokens: true,
    });
  }

  /** 画素へ焼くレイヤーが今フレームにあるか。背面・子の写し取りに必要な準備（文字の輪郭化・ネストの印）を決める。 */
  private frameNeedsCapture(scene: ResolvedScene): boolean {
    return scene.objects.some((obj) => (obj.effects ?? []).some((e) => e.enabled) && (
      this.needsDisplaceCapture(obj)
      || (obj.effects ?? []).some((e) => e.enabled && globalPluginRegistry.getEffectDef(e.type)?.processPixels !== undefined)
      || (obj.isAdjustment === true && obj.adjustmentMode === "raster")
    ));
  }

  /**
   * 焼き込みは 1 レイヤーにつき同時に 1 本。実行中に来た依頼は最新だけ残し、終わりしだい続ける。
   * 古い依頼は表示/cache を更新しない。再生中も最新の依頼のみ確定する。
   */
  private runLatestRaster(entry: ObjectEntry, job: () => Promise<void>): void {
    entry.rasterQueued = job;
    if (entry.rasterRunning) return;
    entry.rasterRunning = true;
    const work = (async () => {
      try {
        // renderFrame が全レイヤーの更新を終えてから写し取る。
        await Promise.resolve();
        while (entry.rasterQueued) {
          const next = entry.rasterQueued;
          entry.rasterQueued = null;
          await next();
        }
      } finally {
        entry.rasterRunning = false;
      }
    })();
    entry.rasterWork = work;
    this.trackRasterWork(work);
  }

  private pushFilterPiece(
    piece: EffectFilter,
    tokens: string[],
    svgFilters: { id: string; primitives: string }[],
    id: string,
  ): void {
    if (piece.kind === "css") {
      tokens.push(piece.fn);
    } else if (piece.kind === "svg") {
      svgFilters.push({ id, primitives: piece.primitives });
      tokens.push(`url(#${id})`);
    }
  }

  private applyFilterTokens(
    entry: ObjectEntry,
    obj: ResolvedObject,
    tokens: string[],
    svgFilters: { id: string; primitives: string }[],
  ): void {
    const filterStr = tokens.join(" ");
    const isAdjustment = obj.isAdjustment === true;
    const filterTarget = !isAdjustment && entry.hasTrackMatte ? entry.contentRoot : entry.div;
    // §5.4f: トラックマット塗りは mask を host に残し、effect filter は inner（contentRoot）へ。
    // この style 代入は毎フレーム無条件で実行する — 非トラックマット時は毎フレーム走る
    // clearMatteSourceStyle（トラックマット離脱後始末）が entry.div.style.filter を "" にリセットするため、
    // ここをキャッシュでスキップすると filter が消えたまま戻らない（実機で確認済み）。
    // 代入自体は安いので無条件実行のコストは無視できる。重い再構築（<defs>/feImage 再デコード）
    // だけを syncSvgFilters 側でキャッシュする。
    entry.div.style.filter = "";
    if (entry.contentRoot !== entry.div) entry.contentRoot.style.filter = "";
    if (isAdjustment) {
      entry.div.style.backdropFilter = filterStr;
      (entry.div.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = filterStr;
    } else {
      entry.div.style.backdropFilter = "";
      (entry.div.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = "";
      filterTarget.style.filter = filterStr;
    }
    this.syncSvgFilters(entry, svgFilters);
  }

  private syncSvgFilters(
    entry: ObjectEntry,
    svgFilters: { id: string; primitives: string }[],
  ): void {
    if (svgFilters.length > 0) {
      // defs の中身（primitives）は props/width/height のみに依存する純関数の出力。
      // 前回と完全一致なら再構築しない — feImage 埋め込み SVG を持つ mosaicLite 等は
      // ブラウザ側の再デコードコストが大きく、毎フレームの無条件再構築は無駄。
      const svgKey = svgFilters.map((f) => f.id + " " + f.primitives).join("");
      if (entry.svgRoot && entry.svgFiltersKey === svgKey) {
        return;
      }
      entry.svgFiltersKey = svgKey;
      if (!entry.svgRoot) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("aria-hidden", "true");
        svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
        entry.div.insertBefore(svg, entry.div.firstChild);
        entry.svgRoot = svg;
      }
      const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
      for (const { id, primitives } of svgFilters) {
        defs.appendChild(this.createSvgFilterElement(id, primitives, entry));
      }
      entry.svgRoot.innerHTML = "";
      entry.svgRoot.appendChild(defs);
    } else {
      entry.svgFiltersKey = null;
      if (entry.svgRoot) {
        entry.svgRoot.remove();
        entry.svgRoot = null;
      }
    }
  }

  private createSvgFilterElement(
    id: string,
    primitives: string,
    entry: Pick<ObjectEntry, "fxLayerW" | "fxLayerH" | "fxMaxDisplaceScale" | "fxUseBackdropDisplace">,
  ): SVGFilterElement {
    const filter = document.createElementNS("http://www.w3.org/2000/svg", "filter");
    filter.setAttribute("id", id);
    filter.setAttribute("color-interpolation-filters", "sRGB");
    const isDisplace = primitives.includes("feDisplacementMap");
    if (isDisplace && entry.fxLayerW > 0 && entry.fxLayerH > 0) {
      // §27.12 改定3: filter region は layer bounds (0,0,w,h) にクランプ（pad しない）。
      // pad すると feImage map 未定義域（channel≈0）で定数変位が発生し素矩形が露出する。
      // クランプで live CSS filter は raster（W×H クリップ）と pixel parity になる。
      filter.setAttribute("filterUnits", "userSpaceOnUse");
      filter.setAttribute("primitiveUnits", "userSpaceOnUse");
      filter.setAttribute("x", "0");
      filter.setAttribute("y", "0");
      filter.setAttribute("width", String(entry.fxLayerW));
      filter.setAttribute("height", String(entry.fxLayerH));
    } else {
      filter.setAttribute("x", "-25%");
      filter.setAttribute("y", "-25%");
      filter.setAttribute("width", "150%");
      filter.setAttribute("height", "150%");
    }
    filter.innerHTML = primitives;
    return filter;
  }

  /** 通常レイヤーの中身を写し取り、effect を画素へ掛けて canvas で出す（§27.12）。 */
  private async runLayerRasterPipeline(
    entry: ObjectEntry,
    obj: ResolvedObject,
    ctx: { width: number; height: number; frame: number },
    chain: ResolvedEffectChain,
    bakePost: boolean,
    presentation: { filter: string; svgFilters: { id: string; primitives: string }[] },
    contentKey: string,
    rasterRunKey: string,
    current: () => boolean,
    resident: boolean,
    retainResident: boolean,
  ): Promise<void> {
    const w = Math.max(1, Math.round(ctx.width));
    const h = Math.max(1, Math.round(ctx.height));
    try {
      // §28.10: layer-local frame をキーにすることで、レイヤーのスライド（move）で
      // comp フレームがずれても内容不変なら再ラスタせず再利用する。
      const cacheKey = { objectId: obj.id, frame: Math.max(0, ctx.frame - obj.inPoint), propsHash: contentKey };
      if (!current()) return;
      const eligible = resident && chain.rasterChain.length > 0
        && chain.rasterChain.every(({ effect }) => effect.type === "mosaic");
      const webGpuRaster=this.webGpuSorterLayerEligible(chain,bakePost);
      const cached = eligible || webGpuRaster ? undefined : await this.frameRenderCache?.get(cacheKey);
      if (!current()) return;
      let buffer: RasterBuffer | undefined = cached?.data;
      if (!buffer) {
        await this.settleSeekingVideos(entry.div);
        // 待つ間に DOM が次のフレームへ進んでいたら、積まれている依頼に任せる。
        if (!current()) return;
        const source = await this.captureLayerContent(entry, w, h);
        if (!current()) return;
        if(webGpuRaster){
          const snapshot=await composeExclusively(async()=>{
            if(!current()||!await ensureWebGpuCompositor()||!current()||!canUseWebGpuCompositor())return null;
            let gpu:WebGpuCompositor|null=null;
            try{
              gpu=new WebGpuCompositor(w,h,"transparent");
              gpu.drawLayer(source,"normal");
              await gpu.applyAdjustment({preFilterStr:"",preSvgFilters:[],preFilterEffects:[],
                postFilterStr:"",postSvgFilters:[],postFilterEffects:[],rasterChain:chain.rasterChain,
                region:{fxLayerW:w,fxLayerH:h,fxMaxDisplaceScale:0,fxUseBackdropDisplace:false},frame:ctx.frame},w,h);
              await gpu.settle();return gpu.finish();
            }catch{gpu?.abort();return null;}
          });
          if(!current())return;
          if(snapshot){
            this.presentRasterCanvas(entry,snapshot);entry.rasterCompletedKey=rasterRunKey;
            this.finalizeRasterPresentation(entry,obj,presentation.filter,presentation.svgFilters);
            return;
          }
        }
        if (eligible) {
          const effects = [...chain.preFilterEffects, ...chain.rasterChain.map(({ effect }) => effect),
            ...(bakePost ? chain.postFilterEffects : [])];
          const snapshot = this.tryResidentSnapshot(source, effects, ctx.frame, obj.opacity);
          const stats = (globalThis as { __mafterResidentLayerStats?: { adopted: number; fallback: number } }).__mafterResidentLayerStats;
          if (snapshot && current()) {
            if (stats) stats.adopted++;
            try {
              this.presentRasterCanvas(entry, snapshot.canvas);
              if (retainResident && !presentation.filter) entry.residentLease = snapshot.lease;
              else snapshot.lease.release();
            } catch (error) {
              snapshot.lease.release();
              throw error;
            }
            entry.rasterCompletedKey = rasterRunKey;
            this.finalizeRasterPresentation(entry, obj, presentation.filter, presentation.svgFilters);
            if (entry.residentLease && !this.residentExportLayer(entry)) this.releaseResidentLease(entry);
            return;
          }
          snapshot?.lease.release();
          if (!current()) return;
          if (stats) stats.fallback++;
        }
        let work: RasterBuffer = canvasToRasterBuffer(source);
        const region = { fxLayerW: w, fxLayerH: h, fxMaxDisplaceScale: chain.fxMaxDisplaceScale, fxUseBackdropDisplace: false };
        const applyFilters = async (
          input: RasterBuffer, tokens: string[], svgFilters: { id: string; primitives: string }[], list: ResolvedEffect[],
        ): Promise<RasterBuffer> => tokens.length === 0 ? input : applyFilterChainToBuffer(
          input, w, h, tokens.join(" "), svgFilters, region, { list, frame: ctx.frame, layerOpacity: obj.opacity },
        );
        work = await applyFilters(work, chain.preTokens, chain.preSvgFilters, chain.preFilterEffects);
        if (!current()) return;
        work = await processRasterChainAsync(work, chain.rasterChain, ctx);
        if (!current()) return;
        if (bakePost) work = await applyFilters(work, chain.postTokens, chain.postSvgFilters, chain.postFilterEffects);
        if (!current()) return;
        if (!this.bufferHasVisiblePixels(work)) throw new Error("layer raster capture empty");
        void this.frameRenderCache?.put(cacheKey, { data: work });
        buffer = work;
      }
      if (!current()) return;
      this.presentRasterCanvas(entry, rasterBufferToCanvas(buffer));
      entry.rasterCompletedKey = rasterRunKey;
      this.finalizeRasterPresentation(entry, obj, presentation.filter, presentation.svgFilters);
    } catch {
      if (current()) this.clearRasterOverlay(entry);
    }
  }

  private webGpuSorterLayerEligible(chain:ResolvedEffectChain,bakePost:boolean):boolean{
    const g=globalThis as {__mafterWebGpuLayerRaster?:boolean;__mafterWebGpuPixelSorter?:boolean};
    return g.__mafterWebGpuLayerRaster===true&&g.__mafterWebGpuPixelSorter===true&&isWebGpuCompositorEnabled()
      &&chain.preTokens.length===0&&(!bakePost||chain.postTokens.length===0)
      &&chain.rasterChain.length===1&&chain.rasterChain[0]!.effect.type==="pixelSorter";
  }

  private tryResidentSnapshot(source: HTMLCanvasElement, effects: ResolvedEffect[], frame: number, opacity: number): {canvas: HTMLCanvasElement; lease: ResidentLayerLease} | null {
    const lease = renderResidentLayer(source, effects, frame, opacity);
    if (!lease) return null;
    let compositor: WebGl2Compositor | null = null;
    let transferred = false;
    try {
      compositor = new WebGl2Compositor(source.width, source.height, "transparent");
      if (!compositor.drawResidentLayer(lease)) return null;
      const canvas = compositor.finish();
      transferred = true;
      return {canvas,lease};
    } catch {
      return null;
    } finally {
      if (compositor) WebGl2Compositor.releaseLock();
      if (!transferred) lease.release();
    }
  }

  /** 停止中・書き出し中は、シーク先の画が出てから写し取る。再生中は今出ている画を使う。 */
  private async settleSeekingVideos(scope: HTMLElement): Promise<void> {
    if (this.previewVideoPlayback) return;
    const waiting = [...scope.querySelectorAll("video")].some((v) => !v.error && v.getAttribute("src") && (v.seeking || v.readyState < 2));
    if (waiting) await this.flushVideoFrames(1000, scope);
  }

  /** レイヤーの中身の要素。透過動画の合成先 canvas（video の兄弟）も含む。 */
  private contentElements(entry: ObjectEntry): HTMLElement[] {
    return [...entry.contentRoot.children].filter((el): el is HTMLElement => (
      el instanceof HTMLElement && el !== entry.rasterCanvas));
  }

  /** レイヤーの中身（effect を除く）を等倍で写し取る。動画・canvas は表示中の要素から読む。 */
  private async captureLayerContent(entry: ObjectEntry, w: number, h: number): Promise<HTMLCanvasElement> {
    const captures = this.contentElements(entry).map((child) => {
      // 写し取りの複製は呼び出しと同時に作られるので、画面には出ない。
      const { visibility } = child.style;
      child.style.visibility = "";
      const capture = captureLayerNode(child, "", "50% 50%", w, h);
      child.style.visibility = visibility;
      return capture;
    });
    const canvases = await Promise.all(captures);
    if (canvases.length === 1) return canvases[0]!;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    const ctx = out.getContext("2d")!;
    for (const canvas of canvases) ctx.drawImage(canvas, 0, 0);
    return out;
  }

  /**
   * §27.4 / §27.12 調整レイヤー — 背面と effect を書き出しと同じ合成器で 1 枚に描き、背面の代わりに出す。
   * 背面の Live 調整・ネスト・描画モードも書き出しと同じ順で掛かる。
   */
  private async runAdjustmentPipeline(entry: ObjectEntry, obj: ResolvedObject, liveFallback: () => void, current: () => boolean): Promise<void> {
    try {
      const comp = this.currentComp;
      if (!current() || !this.root || !comp) return;
      await this.settleSeekingVideos(this.root);
      if (!current()) return;
      await this.flushTrackMattes();
      if (!current()) return;
      const lower = [...this.entries.values()].filter((e) => e !== entry && !e.isAdjustment && e.rasterRunning);
      if (lower.length > 0 && !this.previewVideoPlayback) await Promise.all(lower.map((e) => e.rasterWork));
      if (!current() || !this.root) return;

      const layers = this.getExportLayers();
      const own = layers.findIndex((layer) => layer.div === entry.div);
      if (own < 0) return;
      // 半透明の背景は root にも残っているので、二重に塗らない。
      const bg = comp.background && comp.background.a >= 1 ? rgbaCss(comp.background) : "transparent";
      const canvas = await composeExclusively(() => {
        if (!current()) throw new Error("stale adjustment request");
        return compositeExportFrame({
          getRoot: () => this.root,
          getExportLayers: () => layers.slice(0, own + 1),
          hasAdjustmentLayers: () => true,
          hasCssBlendLayers: () => true,
          hasNestedComposite: () => true,
          hasThreeDContent: () => true,
        }, comp.width, comp.height, comp.width, comp.height, bg, {
          enableGpuCompositor: true,
          directVideoCaptures: true,
          directSolidCaptures: true,
          directImageCaptures: true,
          directTextCaptures: true,
        });
      });
      if (!current()) return;
      this.presentRasterCanvas(entry, canvas);
      this.finalizeRasterPresentation(entry, obj, "", []);
    } catch {
      if (!current()) return;
      this.clearRasterOverlay(entry);
      this.restoreAdjustmentSuppression(obj.id);
      liveFallback();
    }
  }

  private reapplyAdjustmentSuppression(adjustmentId: string, adjustZ: number): void {
    for (const [id, other] of this.entries) {
      if (id === adjustmentId) continue;
      const z = parseInt(other.div.style.zIndex, 10);
      if (z < adjustZ) {
        // 写し取り用の複製には効かないよう、root 配下だけに効く印で隠す。
        other.div.setAttribute(UNDER_ADJUSTMENT_ATTR, "");
        other.suppressedForAdjustment = adjustmentId;
      }
    }
  }

  /** raster 完了後の表示状態（canvas 表示・下位レイヤー抑制・post filter）。 */
  private finalizeRasterPresentation(
    entry: ObjectEntry,
    obj: ResolvedObject,
    postFilterStr: string,
    postSvgFilters: { id: string; primitives: string }[],
  ): void {
    if (obj.isAdjustment) {
      this.restoreAdjustmentSuppression(obj.id);
      // 半透明の調整は、元の画の上に重ねて混ぜる。
      if (obj.opacity >= 1) this.reapplyAdjustmentSuppression(obj.id, Math.round(obj.zOrder * BASE_Z));
      entry.div.style.backdropFilter = "";
      (entry.div.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = "";
    } else {
      for (const child of this.contentElements(entry)) {
        child.style.visibility = "hidden";
      }
      entry.contentHidden = true;
    }
    entry.div.style.filter = postFilterStr;
    this.syncSvgFilters(entry, postSvgFilters);
  }

  private restoreAdjustmentSuppression(adjustmentId: string): void {
    for (const [, other] of this.entries) {
      if (other.suppressedForAdjustment === adjustmentId) {
        other.div.removeAttribute(UNDER_ADJUSTMENT_ATTR);
        other.suppressedForAdjustment = null;
      }
    }
  }

  private releaseResidentLease(entry: ObjectEntry): void {
    entry.residentLease?.release();
    entry.residentLease = null;
  }

  private presentRasterCanvas(entry: ObjectEntry, canvas: HTMLCanvasElement): void {
    this.releaseResidentLease(entry);
    canvas.style.cssText = "position:absolute;top:0;left:0;pointer-events:none";
    if (entry.rasterCanvas) entry.rasterCanvas.replaceWith(canvas);
    else entry.div.appendChild(canvas);
    entry.rasterCanvas = canvas;
  }

  private bufferHasVisiblePixels(buffer: { data: Uint8ClampedArray; width: number; height: number }): boolean {
    const { data } = buffer;
    for (let i = 3; i < data.length; i += 16) {
      if (data[i]! > 0 && (data[i - 3]! > 0 || data[i - 2]! > 0 || data[i - 1]! > 0)) return true;
    }
    return false;
  }

  private clearRasterOverlay(entry: ObjectEntry): void {
    this.releaseResidentLease(entry);
    if (entry.rasterCanvas) {
      entry.rasterCanvas.remove();
      entry.rasterCanvas = null;
    }
    if (entry.contentHidden) {
      for (const child of this.contentElements(entry)) {
        child.style.visibility = "";
      }
      entry.contentHidden = false;
    }
    entry.rasterCompletedKey = null;
  }

  // html comp のメタ情報を DomRenderer に注入する（ProximityPanel / store から呼ぶ）。
  private pendingHtmlComps: Map<string, HtmlComposition> | null = null;

  setHtmlComps(comps: Map<string, HtmlComposition>): void {
    this.pendingHtmlComps = comps;
  }

  // §23 timeline comp ネスト用: 現プロジェクトの timeline comp 一覧を注入する。
  private pendingTimelineComps: Map<string, TimelineComposition> | null = null;

  setTimelineComps(comps: Map<string, TimelineComposition>): void {
    this.pendingTimelineComps = comps;
    this.nestedEvaluatorEpoch++;
  }

  // §23.3b ネスト comp の expression 用: comp ごとの ExpressionEvaluator を注入する。
  // renderNestedComp は子 comp を自前で resolve() するため、トップレベルと違い evaluator が
  // 渡されないと nested comp 内の expression（opacity/effect param 含む）が静的化する。
  private pendingCompEvaluators: Map<string, ExpressionEvaluator> | null = null;

  setCompEvaluators(evaluators: Map<string, ExpressionEvaluator>): void {
    this.pendingCompEvaluators = evaluators;
    this.nestedEvaluatorEpoch++;
  }

  // §5.5f/§23.3b — ネスト comp コンテナごとの「持ち越す el」（key → el）。
  // 毎フレーム作り直すと WebGL context が枯渇する geom3d text と、再帰コンテナのみを保持する。
  // container が捨てられれば Map ごと GC される（WeakMap）。
  private nestedElReuse = new WeakMap<HTMLElement, Map<string, HTMLElement>>();

  // WP-2 — ネスト comp コンテナごとの「オブジェクトラッパ div」永続化（objectId → div）。
  // トップレベル entries（renderFrame の Map<ObjectId, ObjectEntry>）と同じ reconcile モデルを
  // ネストへ移植したもの。container.innerHTML="" による毎フレーム全破棄を廃止する（§23.3e）。
  // container が捨てられれば Map ごと GC される（WeakMap）。
  private nestedWrappers = new WeakMap<HTMLElement, Map<ObjectId, HTMLDivElement>>();
  private nestedRenderStates = new WeakMap<HTMLElement, NestedRenderState>();
  private nestedEffectStates = new WeakMap<HTMLElement, {
    svgRoot: SVGSVGElement | null;
    svgSignature: string;
  }>();

  // §5.5f-1 — ネスト comp コンテナごとの group canvas（host レイヤー id → canvas）。
  // container 単位に分ける＝同じ precomp を 2 回置いても canvas を取り違えない（レイヤー id は共通のため）。
  private nestedGeom3dGroups = new WeakMap<HTMLElement, Map<string, HTMLCanvasElement>>();

  /**
   * §6.5b / §23.3b — コンテナに perspective を設定し、3D 層用の cameraPre を返す。
   * カメラ無しの場合は perspective をクリアし null を返す（ネスト無カメラ comp の無回帰）。
   */
  private setupCameraRig(
    container: HTMLElement,
    scene: { camera?: { fov: number; viewMatrix: Mat4 }; width: number; height: number },
  ): Mat4 | null {
    if (scene.camera) {
      const perspective = scene.height / 2 / Math.tan((scene.camera.fov * Math.PI) / 360);
      container.style.perspective = `${perspective}px`;
      container.style.perspectiveOrigin = "50% 50%";
      // view を root transform に置くと dolly/zoom が効かない（§6.5b）。3D 層へ per-object で焼く。
      container.style.transform = "";
      return multiply(
        translation(scene.width / 2, scene.height / 2, perspective),
        scene.camera.viewMatrix,
      );
    }
    container.style.perspective = "";
    container.style.transform = "";
    return null;
  }

  // §23 ネスト comp をコンテナ div に描画する (Phase 1: 非 reconcile、solid/text/image のみ対応)。
  // html/plugin component を含む子オブジェクトは描画されない（Phase 2 以降で対応）。
  // depth で無限ループを防ぐ（循環参照が挿入時に阻止されるが念のため）。
  private renderNestedComp(container: HTMLElement, childComp: TimelineComposition, childFrame: Frame, depth: number): void {
    if (!isCompNestDepthAllowed(depth)) return;

    // §28.11 — ラスター化対象のネスト comp は comp 単位画像（blob URL）で描く。
    // 写し取るフレームでは使わない（blob URL の画像は写し取れない。書き出しと同じく中身を描く）。
    if (!this.captureFrame && this.nestedCompRasterizer?.isRasterized(childComp.id)) {
      this.renderNestedCompRaster(container, childComp, childFrame);
      return;
    }
    const nestedRenderStart = performance.now();

    const epochs: NestedRenderEpochs = {
      mode: this.nestedModeEpoch,
      resource: this.nestedResourceEpoch,
      evaluator: this.nestedEvaluatorEpoch,
      context: geom3DGlContextEpoch(),
    };
    const resourcesReady = () => [...container.querySelectorAll("img,video")].every((element) => {
      if (element instanceof HTMLImageElement) return !element.getAttribute("src") || element.complete;
      if (element instanceof HTMLVideoElement) {
        return !element.getAttribute("src") || element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
      }
      return true;
    });
    if (canReuseNestedFrame(this.nestedRenderStates.get(container), childComp, childFrame, epochs, resourcesReady())) {
      recordNestedFrameReuse();
      recordNestedFrameReuseDuration(performance.now() - nestedRenderStart);
      return;
    }
    recordNestedFullRender();
    this.nestedRenderStates.set(container, { ...epochs, comp: childComp, childFrame, completed: false });

    // §23.3b: 子 comp の expression を評価するため comp 固有の evaluator を渡す。
    // 渡さないと nested comp 内の wiggle 等が静的化し、opacity/effect param も動かない。
    const childScene = resolve(childComp, childFrame, {
      expressions: this.pendingCompEvaluators?.get(childComp.id),
    });
    // §23.3a: isolation:isolate で内部ブレンドを precomp 内に閉じる（AE collapse OFF 相当）。
    // これで mix-blend-mode が外側へ漏れず、export の単一 capture でも内部ブレンドがネイティブに焼ける。
    const containerStyle = container.style;
    if (containerStyle.position !== "absolute") containerStyle.position = "absolute";
    if (containerStyle.top !== "0px") containerStyle.top = "0";
    if (containerStyle.left !== "0px") containerStyle.left = "0";
    const childWidth = `${childComp.width}px`;
    const childHeight = `${childComp.height}px`;
    if (containerStyle.width !== childWidth) containerStyle.width = childWidth;
    if (containerStyle.height !== childHeight) containerStyle.height = childHeight;
    if (containerStyle.overflow !== "hidden") containerStyle.overflow = "hidden";
    if (containerStyle.transformStyle !== "preserve-3d") containerStyle.transformStyle = "preserve-3d";
    if (containerStyle.isolation !== "isolate") containerStyle.isolation = "isolate";
    const childBackground = childComp.background ? rgbaCss(childComp.background) : "";
    if (containerStyle.background !== childBackground) containerStyle.background = childBackground;
    // §23.3b: ネスト comp は自身のカメラを live で適用（§6.5b と同一リグ）。
    const cameraPre = this.setupCameraRig(container, childScene);

    // WP-2（§23.3e 改訂）: オブジェクトラッパ div を objectId で永続化し、トップレベル
    // entries と同じ reconcile モデルで扱う。以前は毎フレーム container.innerHTML="" で
    // 全ラッパを破棄していたため、text/video/geom3d canvas・再帰コンテナだけを個別に
    // prevEls/nextEls で持ち越す特殊対応が必要だった。ラッパ自体を永続化することで
    // その必要が無くなる（持ち越し対象の一般化）。GL コンテキストを抱える el を毎フレーム
    // 作り直すと Chrome の同時コンテキスト上限（~16）を数十フレームで超えて
    // "Too many active WebGL contexts. Oldest context will be lost." → 3D が消えるため、
    // 離脱したオブジェクトのラッパは GL/video を明示解放してから削除する（順序が肝）。
    const prevEls = this.nestedElReuse.get(container) ?? new Map<string, HTMLElement>();
    const nextEls = new Map<string, HTMLElement>();

    let wrappers = this.nestedWrappers.get(container);
    if (!wrappers) {
      wrappers = new Map<ObjectId, HTMLDivElement>();
      this.nestedWrappers.set(container, wrappers);
    }
    const seenObjIds = new Set<ObjectId>();
    for (const obj of childScene.objects) seenObjIds.add(obj.id);
    // §11.4 離脱する <video> は、入場側が引き継げるように先にプールへ退避する（トップレベルと同じ順序）。
    const stashedVideos = new Set<HTMLElement>();
    for (const [id, wrapperDiv] of wrappers) {
      if (seenObjIds.has(id)) continue;
      if (!this.exportVideoStep) for (const el of this.stashNestedVideos(wrapperDiv)) stashedVideos.add(el);
      this.releaseAlphaGlCompositorsUnder(wrapperDiv);
      wrapperDiv.remove();
      wrappers.delete(id);
    }

    // §5.5f-1/-2 canvas のまとめ方はネストでもトップレベルと同じ規則で決める。
    let geom3dGroups = this.nestedGeom3dGroups.get(container);
    if (!geom3dGroups) {
      geom3dGroups = new Map<string, HTMLCanvasElement>();
      this.nestedGeom3dGroups.set(container, geom3dGroups);
    }
    // ネストは親で拡大されうるので、表示倍率に合わせた縮小はしない。
    const geom3dPlan = this.planGeom3D(childScene, geom3dGroups, null);
    // §23.3d export — この comp（再帰的に）に調整レイヤーがあれば子座標系で1枚へ確定する必要がある。
    let needsComposite = false;
    let orderCursor: ChildNode | null = container.firstChild;
    for (const obj of childScene.objects) {
      let div = wrappers.get(obj.id);
      if (!div) {
        div = document.createElement("div");
        div.style.position = "absolute";
        div.style.top = "0";
        div.style.left = "0";
        div.style.transformOrigin = "0 0";
        div.dataset.objectId = obj.id; // トップレベル entries と同じ規約（デバッグ・テスト用の識別子。描画に影響しない）。
        wrappers.set(obj.id, div);
      }
      // WP-2: このフレームで touch しない旧子要素（isAdj トグル・component 型変更で
      // 孤立した el）を検出するため、処理前の子ノード集合を控えておく。
      const beforeChildren = new Set<ChildNode>(div.childNodes);
      const touchedChildren = new Set<ChildNode>();
      const xform = objectWorldTransformWithCamera(cameraPre, obj);
      const isAdj = obj.isAdjustment === true;
      const nestedOpacity = geom3dPlan.bakedOpacity.has(obj.id) || shouldForceOpaqueForDither(obj.effects, obj.opacity)
        ? "1"
        : String(obj.opacity);
      const transform = mat4ToCss(xform);
      const zIndex = String(Math.round(obj.zOrder * BASE_Z));
      if (div.style.transform !== transform) {
        div.style.transform = transform;
        recordNestedStyleDomWrite();
      }
      if (div.style.opacity !== nestedOpacity) {
        div.style.opacity = nestedOpacity;
        recordNestedStyleDomWrite();
      }
      if (div.style.zIndex !== zIndex) {
        div.style.zIndex = zIndex;
        recordNestedStyleDomWrite();
      }
      if (isAdj) {
        // §23.3d: 調整レイヤーは comp 全面の空 div とし、effect を backdrop-filter で背後へ効かせる。
        // コンテンツ component は描かない（背後を覆わないため）。
        const width = `${childComp.width}px`;
        const height = `${childComp.height}px`;
        if (div.style.width !== width) { div.style.width = width; recordNestedStyleDomWrite(); }
        if (div.style.height !== height) { div.style.height = height; recordNestedStyleDomWrite(); }
        if (div.style.background !== "transparent") { div.style.background = "transparent"; recordNestedStyleDomWrite(); }
        if (div.style.pointerEvents !== "none") { div.style.pointerEvents = "none"; recordNestedStyleDomWrite(); }
        div.dataset["nestedMode"] = "adjustment";
      } else {
        if (div.dataset["nestedMode"] === "adjustment") {
          div.style.width = "";
          div.style.height = "";
          div.style.background = "";
          div.style.pointerEvents = "";
          recordNestedStyleDomWrite();
        }
        div.dataset["nestedMode"] = "content";
        for (const [ci, c] of obj.components.entries()) {
          // 型まで含めた key。components の並び替え・型変更で誤再利用しない。
          const reuseKey = `${obj.id}:${ci}:${c.type}`;
          if (c.type === "comp") {
            // ネストされた comp は再帰描画（深度制限付き）
            const nestedCompId = c.props["compId"] as string | undefined;
            const nestedComp = this.pendingTimelineComps?.get(nestedCompId ?? "");
            if (nestedComp) {
              // コンテナを持ち越す＝深い階層（depth 2+）の geom3d canvas も生き延びる。
              // renderNestedComp は container の style/children を毎フレーム全書き換えするため再利用は無害。
              const innerEl = prevEls.get(reuseKey) ?? document.createElement("div");
              nextEls.set(reuseKey, innerEl);
              const inPoint = (c.props["_inPoint"] as number) ?? 0;
              const trimStart = (c.props["trimStart"] as number) ?? 0;
              const parentFps = (c.props["_parentFps"] as number) ?? childComp.fps;
              const nestedFrame = compChildFrame(childFrame, inPoint, trimStart, nestedComp.duration, parentFps, nestedComp.fps);
              this.renderNestedComp(innerEl, nestedComp, nestedFrame, depth + 1);
              // §23.3d: 深い子に調整があれば、この comp も親の単一 capture では焼けない（再帰合成へ）。
              if ((innerEl as ExportTaggedElement).__nestedComposite?.needsComposite) needsComposite = true;
              div.appendChild(innerEl);
              touchedChildren.add(innerEl);
            }
            continue;
          }
          // text/video だけ el を持ち越す。text は geom3d canvas（WebGL context）の宿主。
          // video は毎フレーム新規要素にすると <video> の decode/再生状態が全て失われ、
          // 再生が一切進まなくなる（トップレベルの acquireVideoFromPool 相当をネストにも適用）。
          // updateComponentEl が中身を毎フレーム全書き換えする（text: 3D=applyGeom3DText /
          // 2D=clearGeom3DCanvas+applyTextEl、video: src/seek/syncVideoElementTime）ため、
          // 再利用しても描画結果は変わらない。他型は従来どおり毎フレーム新規。
          const persistsAcrossFrames = c.type === "text" || c.type === "video";
          const hostInPoint = (c.props["_hostInPoint"] as number | undefined) ?? 0;
          const pooledAsset = c.type === "video" && !this.exportVideoStep ? c.props["asset"] : undefined;
          const el = (persistsAcrossFrames ? prevEls.get(reuseKey) : undefined)
            ?? (typeof pooledAsset === "string" && pooledAsset !== ""
              ? this.acquireVideoFromPool(
                  pooledAsset,
                  (childFrame - hostInPoint + ((c.props["trimStart"] as number | undefined) ?? 0)) / childComp.fps,
                  childFrame,
                  childComp.fps,
                )
              : null)
            ?? createComponentEl(c.type);
          if (persistsAcrossFrames) nextEls.set(reuseKey, el);
          // §16.2 split alpha: ensureSplitAlphaCompanion は video.parentElement に依存するため、
          // updateComponentEl より先に append する（順序を変えると nested comp 内の split alpha
          // video が「parent なし」で例外を投げる）。
          div.appendChild(el);
          touchedChildren.add(el);
          const nestedPersistentlyMuted = this.persistentlyMutedVideoIds?.has(obj.id) ?? false;
          // §5.5f/§23.3b: ネスト comp でも 3D-extrude text を実投影する。カメラ・comp 寸法は
          // 「子 comp のもの」を渡す — precomp 内の 3D は子の座標系で解決され、外側の変換は
          // container 側の CSS transform が担う（AE collapse OFF 相当）。
          const nestedGeom3dCamera = this.geom3dContext(
            geom3dPlan, obj, cameraPre, childScene.camera?.fov ?? null, childComp.width, childComp.height,
          );
          updateComponentEl(el, c.type, c.props, this.frameTextQuality, this.fontCache, this.imageCache, childFrame, hostInPoint, childComp.fps, this.previewVideoPlayback, this.exportVideoStep, false, this.muteVideoPlayback, this.timelineRunsFree, nestedPersistentlyMuted, nestedGeom3dCamera);
        }
      }
      // WP-2: このフレーム touch しなかった旧子要素を除去する（isAdj トグルで content div から
      // 調整 div へ切り替わった・component 型が変わって別 el に切り替わった等）。GL/video の
      // 明示解放は「型ごと・key ごと」の prevEls/nextEls 差分（関数末尾）が責務を持つため、ここでは
      // DOM からの除去のみ行い二重 teardown を避ける（text/video/comp 以外の型は resource を
      // 保持しないため node.remove() のみで十分）。
      for (const child of beforeChildren) {
        if (touchedChildren.has(child)) continue;
        if (child instanceof SVGSVGElement && child.dataset["nestedEffects"] === "1") continue;
        child.remove();
      }
      if (div !== orderCursor) {
        container.insertBefore(div, orderCursor);
        recordNestedStyleDomWrite();
      }
      orderCursor = div.nextSibling;
      // §23.3a: トップレベルと挙動を揃える（ラスタ無し・append 後に実測サイズで filter region 決定）。
      setBlendModeStyle(div, obj.blendMode);

      if (this.exportCompositeMode || this.captureFrame) {
        // §23.3d export — backdrop-filter は foreignObject で落ちるため、調整は live に立てず
        // 解決済み chain をレイヤメタに保存し、exportComposite が子座標系で背面 master へ焼く。
        let exportChain: ExportChain | null = null;
        if (isAdj) {
          const ctx = {
            width: childComp.width,
            height: childComp.height,
            frame: childFrame,
            layerOpacity: obj.opacity,
          };
          const ec = resolveEffectChain(obj.effects ?? [], ctx, `nfx-${obj.id}`);
          exportChain = {
            preFilterStr: ec.preTokens.join(" "),
            preSvgFilters: ec.preSvgFilters,
            preFilterEffects: ec.preFilterEffects,
            postFilterStr: ec.postTokens.join(" "),
            postSvgFilters: ec.postSvgFilters,
            postFilterEffects: ec.postFilterEffects,
            rasterChain: ec.rasterChain,
            region: {
              fxLayerW: Math.max(1, Math.round(childComp.width)),
              fxLayerH: Math.max(1, Math.round(childComp.height)),
              fxMaxDisplaceScale: ec.fxMaxDisplaceScale,
              fxUseBackdropDisplace: ec.hasDisplacementFx,
            },
            frame: childFrame,
          };
          needsComposite = true;
          // preview では画面にも出ているので、live の調整も掛けておく。
          if (!this.exportCompositeMode) this.applyNestedLiveEffects(div, obj, childFrame, childComp.width, childComp.height);
        } else {
          // 通常レイヤーの live filter は foreignObject で焼けるので従来どおり適用。
          this.applyNestedLiveEffects(div, obj, childFrame, childComp.width, childComp.height);
        }
        (div as ExportTaggedElement).__exportLayer = {
          div,
          blendMode: obj.blendMode,
          isAdjustment: isAdj,
          exportChain,
          nestedResidentCandidate: this.exportCompositeMode && obj.components.length === 1 && obj.components[0]?.type === "comp"
            && !obj.threeD && !obj.trackMatte && !obj.isTrackMatteSource && !(obj.effects ?? []).some(e => e.enabled),
        };
      } else {
        // preview: 調整は backdrop-filter（region=comp 寸法）、通常は filter（region=実測 div）。
        this.applyNestedLiveEffects(div, obj, childFrame, childComp.width, childComp.height);
      }
    }

    // 今フレーム使われなかった持ち越し el（レイヤー削除・3D OFF・型変更）は明示的に解放する。
    for (const [key, el] of prevEls) {
      if (nextEls.get(key) === el || stashedVideos.has(el)) continue;
      this.releaseAlphaGlCompositorsUnder(el);
      if (el instanceof HTMLVideoElement) this.teardownVideoElement(el);
    }
    this.nestedElReuse.set(container, nextEls);

    if (this.exportCompositeMode || this.captureFrame) {
      const meta: NestedCompositeMeta = {
        needsComposite,
        perspective: container.style.perspective,
        perspectiveOrigin: container.style.perspectiveOrigin || "50% 50%",
        width: childComp.width,
        height: childComp.height,
        background: childComp.background ? rgbaCss(childComp.background) : "transparent",
        residentKey: {
          owner: this.nestedOwnerId,
          compId: childComp.id,
          instance: nestedCompInstanceId(childComp),
          frame: childFrame,
          mode: epochs.mode,
          resource: epochs.resource,
          evaluator: epochs.evaluator,
          context: epochs.context,
          // 子 DOM が frame/epoch の純関数と言えるときだけ温存する（動画・iframe・canvas・音声は除外）。
          stable: resourcesReady() && container.querySelector("video,iframe,audio,canvas") === null,
        },
      };
      (container as ExportTaggedElement).__nestedComposite = meta;
      container.setAttribute("data-nested-composite", needsComposite ? "1" : "0");
      if (needsComposite) this.frameHasNestedComposite = true;
    }
    this.nestedRenderStates.set(container, {
      ...epochs,
      comp: childComp,
      childFrame,
      completed: resourcesReady(),
    });
    recordNestedFullRenderDuration(performance.now() - nestedRenderStart);
  }

  /**
   * §23.3a/§23.3d — ネスト comp 内オブジェクトに live filter 系 effect を適用する（ラスタ無し）。
   * `EffectDef.apply()` の css/svg ピースのみ。`kind:"raster"` と full displacement
   * （wave/ripple/turbulentDisplace）は raster 経路を要するため live では適用しない
   * （それらは §28.11 の comp 単位ラスタ経路で反映される）。
   *
   * 調整レイヤー（§23.3d）は `backdrop-filter` で背後（自 precomp 内の下位レイヤー）へ効かせる。
   * 中身が空で実寸が取れないため filter region は comp 寸法（compW/compH）でクランプする。
   * 通常レイヤーは従来どおり `filter`（region=実測 div サイズ、fallback=comp 寸法）。
   */
  private applyNestedLiveEffects(
    div: HTMLElement,
    obj: ResolvedObject,
    frame: Frame,
    compW: number,
    compH: number,
  ): void {
    const effects = obj.effects ?? [];
    const isAdj = obj.isAdjustment === true;
    const hasEnabledEffects = effects.some((effect) => effect.enabled);
    const w = !hasEnabledEffects
      ? 1
      : isAdj
        ? Math.max(1, Math.round(compW))
        : Math.max(1, Math.round(div.offsetWidth || compW || 0));
    const h = !hasEnabledEffects
      ? 1
      : isAdj
        ? Math.max(1, Math.round(compH))
        : Math.max(1, Math.round(div.offsetHeight || compH || 0));
    const ctx = { width: w, height: h, frame, layerOpacity: obj.opacity, renderScale: this.renderScale };
    const tokens: string[] = [];
    const svgFilters: { id: string; primitives: string }[] = [];
    let i = 0;
    for (const effect of effects) {
      if (!effect.enabled) continue;
      // full displacement は raster 必須（§27.12）→ live では skip。LIVE セットは region クランプ済みで適用可。
      if (
        DISPLACEMENT_EFFECT_TYPES.has(effect.type) &&
        !LIVE_DISPLACEMENT_EFFECT_TYPES.has(effect.type)
      ) {
        continue;
      }
      const def = globalPluginRegistry.getEffectDef(effect.type);
      if (!def) continue;
      const piece = def.apply(effect.props, ctx);
      if (!piece || piece.kind === "raster") continue; // raster 系は live 不可
      this.pushFilterPiece(piece, tokens, svgFilters, `nfx-${obj.id}-${i++}`);
    }
    const filterStr = tokens.join(" ");
    if (isAdj) {
      if (div.style.filter !== "") {
        div.style.filter = "";
        recordNestedEffectDomWrite();
      }
      if (div.style.backdropFilter !== filterStr) {
        div.style.backdropFilter = filterStr;
        recordNestedEffectDomWrite();
      }
      const webkitStyle = div.style as CSSStyleDeclaration & { webkitBackdropFilter?: string };
      if (webkitStyle.webkitBackdropFilter !== filterStr) {
        webkitStyle.webkitBackdropFilter = filterStr;
        recordNestedEffectDomWrite();
      }
    } else {
      if (div.style.backdropFilter !== "") {
        div.style.backdropFilter = "";
        recordNestedEffectDomWrite();
      }
      const webkitStyle = div.style as CSSStyleDeclaration & { webkitBackdropFilter?: string };
      if (webkitStyle.webkitBackdropFilter !== "") {
        webkitStyle.webkitBackdropFilter = "";
        recordNestedEffectDomWrite();
      }
      if (div.style.filter !== filterStr) {
        div.style.filter = filterStr;
        recordNestedEffectDomWrite();
      }
    }
    let state = this.nestedEffectStates.get(div);
    if (!state) {
      state = { svgRoot: null, svgSignature: "" };
      this.nestedEffectStates.set(div, state);
    }
    if (svgFilters.length === 0) {
      if (state.svgRoot) {
        state.svgRoot.remove();
        state.svgRoot = null;
        state.svgSignature = "";
        recordNestedEffectDomWrite();
      }
      return;
    }
    const svgSignature = JSON.stringify([w, h, svgFilters]);
    if (state.svgRoot?.isConnected && state.svgSignature === svgSignature) return;
    const svg = state.svgRoot ?? document.createElementNS(SVG_NS, "svg");
    svg.dataset["nestedEffects"] = "1";
    svg.setAttribute("aria-hidden", "true");
    svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
    const defs = document.createElementNS(SVG_NS, "defs");
    const filterEntry: Pick<ObjectEntry, "fxLayerW" | "fxLayerH" | "fxMaxDisplaceScale" | "fxUseBackdropDisplace"> = {
      fxLayerW: w,
      fxLayerH: h,
      fxMaxDisplaceScale: 0,
      fxUseBackdropDisplace: false,
    };
    for (const { id, primitives } of svgFilters) {
      defs.appendChild(this.createSvgFilterElement(id, primitives, filterEntry));
    }
    svg.replaceChildren(defs);
    if (svg.parentElement !== div) div.insertBefore(svg, div.firstChild);
    state.svgRoot = svg;
    state.svgSignature = svgSignature;
    recordNestedEffectDomWrite();
  }

  // §28.11 — ネスト comp を comp 単位画像で描画。単一 <img> を再利用し、新フレームの
  // raster を非同期取得して swap する。取得待ちの間は直前の画像を保持（ちらつき回避）。
  private renderNestedCompRaster(container: HTMLElement, childComp: TimelineComposition, childFrame: Frame): void {
    container.style.cssText = `position:absolute;top:0;left:0;width:${childComp.width}px;height:${childComp.height}px;overflow:hidden`;
    if (childComp.background) container.style.background = rgbaCss(childComp.background);
    else container.style.background = "";

    let img = container.firstElementChild as HTMLImageElement | null;
    if (!img || img.tagName !== "IMG" || img.dataset["precompRaster"] !== "1") {
      container.innerHTML = "";
      img = document.createElement("img");
      img.dataset["precompRaster"] = "1";
      img.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;object-fit:fill;";
      container.appendChild(img);
    }
    const reqImg = img;
    // 最新リクエストのみ反映するためのトークン（dataset 経由・古い結果は破棄）。
    reqImg.dataset["reqFrame"] = String(childFrame);
    const rasterizer = this.nestedCompRasterizer;
    if (!rasterizer) return;
    void rasterizer.getRaster(childComp.id, childFrame).then((url) => {
      if (!url) return;
      // 取得中に別フレームが要求されていたら破棄。
      if (reqImg.dataset["reqFrame"] !== String(childFrame)) return;
      if (reqImg.src !== url) reqImg.src = url;
    });
  }
}

/**
 * split⇄packed（あるいは両方→none）のモード切替時、直前のモードの companion 要素・GL compositor が
 * 残らないよう「keep 以外」の残骸を消す。asset 差し替えで alphaMode が split→packed や packed→split
 * に変わっても、旧 companion のデコード継続・二重表示・GL 予算リークが起きないようにする。
 */
function clearAlphaRemnants(parent: ParentNode, keep: "split" | "packed" | "none"): void {
  if (keep !== "split") {
    for (const node of parent.querySelectorAll(
      `video.${SPLIT_ALPHA_VIDEO_CLASS}, canvas.${SPLIT_ALPHA_CANVAS_CLASS}, canvas.${SPLIT_ALPHA_MASK_SCRATCH_CLASS}`,
    )) {
      if (node instanceof HTMLCanvasElement && node.classList.contains(SPLIT_ALPHA_CANVAS_CLASS)) {
        releaseSplitAlphaGlCompositor(node);
      }
      node.remove();
    }
  }
  if (keep !== "packed") {
    for (const node of parent.querySelectorAll(
      `canvas.${PACKED_ALPHA_CANVAS_CLASS}, canvas.${PACKED_ALPHA_MASK_SCRATCH_CLASS}`,
    )) {
      if (node instanceof HTMLCanvasElement && node.classList.contains(PACKED_ALPHA_CANVAS_CLASS)) {
        releasePackedAlphaGlCompositor(node);
      }
      node.remove();
    }
  }
}

/** text component が指定するフォントのアウトライン（system フォントや未ロード時は null）。 */
function textComponentFont(props: Record<string, unknown>, fontCache: FontOutlineCache | null) {
  const family = typeof props["font"] === "string" ? props["font"] : "sans-serif";
  const weight = typeof props["weight"] === "number" ? props["weight"] : 400;
  return fontCache?.getFont(family, weight) ?? null;
}

function updateComponentEl(
  el: HTMLElement,
  type: string,
  props: ResolvedComponent["props"],
  textQuality: "draft" | "precise" = "draft",
  fontCache: FontOutlineCache | null = null,
  imageCache: ImageAssetCache | null = null,
  hostFrame = 0,
  hostInPoint = 0,
  fps = 30,
  previewVideoPlayback = false,
  exportVideoStep = false,
  forceSeek = false,
  muteVideoPlayback = false,
  timelineRunsFree = false,
  /** fix-plan-v2plus (bundle 専用): 音声抽出済み video は gesture unmute 後も常時ミュート維持。 */
  persistentlyMuted = false,
  /** §5.5f 3D-extrude text の実 MVP 投影に必要なカメラ/world/comp サイズ（text 以外は未使用）。 */
  geom3dCamera: Geom3DCameraContext | null = null,
): void {
  switch (type) {
    case "solid": {
      const color = props["color"] as RGBA | undefined;
      const size = props["size"] as { x: number; y: number } | undefined;
      el.style.width = size ? `${size.x}px` : "100%";
      el.style.height = size ? `${size.y}px` : "100%";
      el.style.background = color ? rgbaCss(color) : "#888";
      break;
    }
    case "shape": {
      const fill = props["fill"] as RGBA | undefined;
      const kind = props["kind"] as string | undefined;
      // §5.5d: kind="merge" は他レイヤー参照の Boolean 合成結果（Illustrator Pathfinder 相当）を描画する。
      const usesSvgPath = kind === "path" || kind === "merge";
      if (usesSvgPath) {
        // §5.5c/§5.5d: vertices（または merge 合成）ベースの自由パス。CSS box は使わず
        // 子 <svg><path> で描画する（既存 rect/ellipse の box style を残すと path 切替後も
        // 背景が透けて残るため明示的に解除）。
        el.style.width = "0px";
        el.style.height = "0px";
        el.style.background = "transparent";
        el.style.borderRadius = "0";
        let svg = el.querySelector("svg[data-mafter-shape-path]") as SVGSVGElement | null;
        if (!svg) {
          svg = document.createElementNS(SVG_NS, "svg") as unknown as SVGSVGElement;
          svg.dataset.mafterShapePath = "1";
          svg.style.cssText = "position:absolute;top:0;left:0;overflow:visible;pointer-events:none";
          const pathEl = document.createElementNS(SVG_NS, "path");
          svg.appendChild(pathEl);
          el.appendChild(svg);
        }
        const pathEl = svg.querySelector("path")!;
        const rings = props["rings"] as ResolvedShapeVertex[][] | undefined;
        if (kind === "merge") {
          const resolvedMergeRings = props["resolvedMergeRings"] as { op: BooleanOp; ring: Ring }[] | undefined;
          pathEl.setAttribute("d", resolvedMergeRings ? multiPolygonToPathD(composeRings(resolvedMergeRings)) : "");
          pathEl.setAttribute("fill-rule", "evenodd");
        } else if (rings && rings.length > 0) {
          // §5.5e: merge の Bake（Illustrator Expand 相当）で生まれた複数リング（穴・分離図形）。
          // vertices より優先。
          pathEl.setAttribute("d", buildMultiRingPathD(rings));
          pathEl.setAttribute("fill-rule", "evenodd");
        } else {
          const vertices = props["vertices"] as ResolvedShapeVertex[] | undefined;
          pathEl.setAttribute("d", vertices ? buildShapePathD(vertices) : "");
          pathEl.removeAttribute("fill-rule");
        }
        pathEl.setAttribute("fill", fill ? rgbaCss(fill) : "#888");
        break;
      }
      // path/merge から戻された場合、残置 svg を掃除する。
      const staleSvg = el.querySelector("svg[data-mafter-shape-path]");
      if (staleSvg) el.removeChild(staleSvg);
      const size = props["size"] as { x: number; y: number } | undefined;
      const radiusTL = (props["radiusTL"] as number | undefined) ?? 0;
      const radiusTR = (props["radiusTR"] as number | undefined) ?? 0;
      const radiusBR = (props["radiusBR"] as number | undefined) ?? 0;
      const radiusBL = (props["radiusBL"] as number | undefined) ?? 0;
      el.style.width = size ? `${size.x}px` : "100px";
      el.style.height = size ? `${size.y}px` : "100px";
      el.style.background = fill ? rgbaCss(fill) : "#888";
      el.style.borderRadius = kind === "ellipse" ? "50%" : `${radiusTL}px ${radiusTR}px ${radiusBR}px ${radiusBL}px`;
      break;
    }
    case "text": {
      const font = textComponentFont(props, fontCache);
      // §5.5f 3D 押し出し（実 MVP 投影・非破壊トグル）。system フォント（アウトライン抽出不可）
      // またはメッシュ生成失敗、あるいは geom3dCamera 未提供のときは既存 2D 描画へフォールバック
      // する（§26.4.1 と同じ制約）。ネスト comp も §23.3b で子 comp のカメラを渡す＝3D のまま描く。
      const geom3d = parseGeom3DParams(props);
      const usedGeom3D = geom3d.enabled && geom3dCamera !== null && applyGeom3DText(el, props, font, geom3d, geom3dCamera);
      if (usedGeom3D) {
        // 親 div（entry.div）に applyObject が焼いた CSS 3D 傾け（matrix3d）を打ち消す。
        // GL 側の mvp が実投影を担うため、el/canvas はスクリーン空間 2D 配置のままでよい。
        if (el.parentElement) el.parentElement.style.transform = "";
      } else {
        clearGeom3DCanvas(el);
        applyTextEl(el, props, textQuality, font);
      }
      break;
    }
    case "image": {
      const img = el as HTMLImageElement;
      const fit = props["fit"] as string | undefined;
      img.style.objectFit = (fit as "contain" | "cover" | "fill") ?? "contain";
      const assetId = props["asset"] as string | undefined;
      const src = assetId ? (imageCache?.getUrl(assetId) ?? "") : "";
      if (img.getAttribute("src") !== src) img.src = src;
      const size = assetId ? imageCache?.getSize(assetId) : null;
      if (size) {
        img.style.width = `${size.width}px`;
        img.style.height = `${size.height}px`;
      }
      break;
    }
    case "video": {
      const video = el as HTMLVideoElement;
      const fit = props["fit"] as string | undefined;
      video.style.objectFit = (fit as "contain" | "cover" | "fill") ?? "contain";
      const assetId = props["asset"] as string | undefined;
      // §11.4b 画質ティアに応じた映像ファイルを選択（プロキシ無→原本フォールバック）。音声は別経路で常に原本。
      const quality = normalizeFootageQuality(props["footageQuality"]);
      // §16.2b packed alpha は decode-bound 回避のため preview/bundle live で既定 proxy tier に
      // 差し替える。決定論 export（exportStep）は packed 専用の Export Quality プロパティ
      // （既定 original）を使う — preview quality（quality/footageQuality）とは独立に選べる。
      // preview quality が PACKED_SAME_AS_EXPORT（Same as Export Quality）のときは Export Quality
      // にそのまま追従する。URL とレイアウト（下の packedLayout）は必ず同じ effQuality で対にして引く。
      const isPackedAsset = assetId ? imageCache?.getPackedAlphaLayout(assetId) != null : false;
      const effQuality = isPackedAsset
        ? effectivePackedQuality(normalizePackedPreviewSelection(props["footageQuality"]), {
            exportStep: exportVideoStep,
            exportQuality: normalizeFootageQuality(props["packedExportQuality"]),
          })
        : quality;
      const src = assetId ? (imageCache?.getUrlForQuality(assetId, effQuality) ?? "") : "";
      if (video.getAttribute("src") !== src) {
        // `video.src = ""` resolves against the document, so the element spends forever loading
        // the page as media: networkState LOADING, readyState 0, no error, nothing buffered. That
        // is indistinguishable from a slow decode and cost a whole session to track down. With no
        // source, say so — the footage checks then fail immediately and legibly.
        if (src) video.src = src;
        else video.removeAttribute("src");
        // §11.4 mute は syncVideoElementTime がモード別に制御（再生中のみアンミュート）。
        // 初期状態は scrub 経路で muted=true になる。
        video.muted = true;
        video.playsInline = true;
        video.preload = "auto";
        video.controls = false;
      }
      attachPresentedClock(video);
      const trimStart = (props["trimStart"] as number | undefined) ?? 0;
      const t = Math.max(0, (hostFrame - hostInPoint) / fps + trimStart / fps);
      // §11.4 内蔵音声の音量（resolve 済み scalar）。再生中のみ実際に鳴る（muted 制御は syncVideoElementTime）。
      const gain = typeof props["gain"] === "number" ? (props["gain"] as number) : 1;
      video.volume = Math.max(0, Math.min(1, gain));
      // §11.4 カット境界の resync 要否は「ct と target の差」ではなく target の軌道の連続性で
      // 判定する（decode lag を理由に seek すると、真に連続するシームレス境界の映像・音声の
      // 連続をカットごとに壊す）。trim-in がずれた再取得のみ半フレーム精度で seek。
      const prevTargetSec = Number(video.dataset.mafterTargetSec);
      const prevTargetFrame = Number(video.dataset.mafterTargetFrame);
      const cutSeek =
        forceSeek &&
        !isSourceContinuousAcrossCut(
          Number.isFinite(prevTargetSec) ? prevTargetSec : undefined,
          Number.isFinite(prevTargetFrame) ? prevTargetFrame : undefined,
          t,
          hostFrame,
          fps,
        );
      syncVideoElementTime(video, t, fps, {
        playbackMode: previewVideoPlayback,
        exportStep: exportVideoStep,
        forceSeek: cutSeek,
        compensateSeek: timelineRunsFree,
        forceMuted: muteVideoPlayback || persistentlyMuted,
        presentedSec: getPresentedMediaTimeSec(video) ?? undefined,
      });
      if (exportVideoStep) {
        video.setAttribute(EXPORT_VIDEO_TARGET_ATTR, String(t));
      } else {
        video.removeAttribute(EXPORT_VIDEO_TARGET_ATTR);
      }
      // §11.4 preview/bundle warm-up 用に現フレームの target 時刻と assetId を記録（export attr とは別）。
      // mafterTargetFrame はカット境界の連続性判定（isSourceContinuousAcrossCut）が読む。
      video.dataset.mafterTargetSec = String(t);
      video.dataset.mafterTargetFrame = String(hostFrame);
      if (assetId) video.dataset.mafterVideoAsset = assetId;
      else delete video.dataset.mafterVideoAsset;
      const size = assetId ? imageCache?.getSize(assetId) : null;
      if (size) {
        video.style.width = `${size.width}px`;
        video.style.height = `${size.height}px`;
      }
      const alphaUrl = assetId ? imageCache?.getAlphaVideoUrl(assetId) : null;
      const packedLayout = !alphaUrl && assetId
        ? imageCache?.getPackedAlphaLayoutForQuality(assetId, effQuality) ?? null
        : null;
      if (alphaUrl) {
        if (video.parentElement) clearAlphaRemnants(video.parentElement, "split");
        const companion = ensureSplitAlphaCompanion(video);
        if (companion.alphaVideo.getAttribute("src") !== alphaUrl) {
          companion.alphaVideo.src = alphaUrl;
          companion.alphaVideo.muted = true;
          companion.alphaVideo.playsInline = true;
          companion.alphaVideo.preload = "auto";
          companion.alphaVideo.controls = false;
        }
        mirrorSplitAlphaVideoState(video, companion.alphaVideo);
        syncVideoElementTime(companion.alphaVideo, t, fps, {
          playbackMode: previewVideoPlayback,
          exportStep: exportVideoStep,
          forceSeek: cutSeek,
          compensateSeek: timelineRunsFree,
          forceMuted: muteVideoPlayback || persistentlyMuted,
        });
        // §16.2 genlock: 定常再生中（scrub/export/カット境界/pause のいずれでもない）
        // だけ、color の実 currentTime に合わせて alpha の playbackRate を穏やかに補正する。
        // それ以外（export の決定論 seek 等）は rate を必ず 1 に戻す（INV-2 非干渉）。
        if (previewVideoPlayback && !cutSeek && !video.paused && !companion.alphaVideo.paused) {
          applyAlphaGenlock(video, companion.alphaVideo);
        } else {
          resetAlphaGenlockRate(companion.alphaVideo);
        }
        if (exportVideoStep) {
          companion.alphaVideo.setAttribute(EXPORT_VIDEO_TARGET_ATTR, String(t));
        } else {
          companion.alphaVideo.removeAttribute(EXPORT_VIDEO_TARGET_ATTR);
        }
        setSplitAlphaPresentation(
          video,
          companion,
          true,
          size?.width ?? 100,
          size?.height ?? 100,
        );
        const drew = compositeSplitAlpha(
          video,
          companion.alphaVideo,
          companion.canvas,
          companion.maskScratch,
        );
        // §16.2 scrub 直後は seek/decode 中で読めないことがある。1 回描画に失敗した
        // ときだけ ready 後の再描画を予約する（stale canvas 固定の防止）。
        if (!drew) {
          scheduleSplitAlphaRedrawWhenReady(
            video,
            companion.alphaVideo,
            companion.canvas,
            companion.maskScratch,
          );
        }
      } else if (packedLayout) {
        // §2.2 packed alpha: <video> は 1 本だけ。companion/genlock は不発（1クロックのため不要）。
        if (video.parentElement) clearAlphaRemnants(video.parentElement, "packed");
        const companion = ensurePackedAlphaCompanion(video);
        setPackedAlphaPresentation(
          video,
          companion,
          true,
          size?.width ?? 100,
          size?.height ?? packedLayout.contentHeight,
        );
        const drew = compositePackedAlpha(video, companion.canvas, companion.maskScratch, packedLayout);
        if (!drew) {
          schedulePackedAlphaRedrawWhenReady(video, companion.canvas, companion.maskScratch, packedLayout);
        }
      } else {
        if (video.parentElement) clearAlphaRemnants(video.parentElement, "none");
        video.style.opacity = "";
      }
      break;
    }
  }
}

function mat4ToCss(m: readonly number[]): string {
  return `matrix3d(${m.join(",")})`;
}

function createComponentEl(type: string): HTMLElement {
  if (type === "image") {
    const img = document.createElement("img");
    img.style.cssText = "position:absolute;top:0;left:0;pointer-events:none";
    return img;
  }
  if (type === "video") {
    const video = document.createElement("video");
    video.controls = false;
    video.style.cssText = "position:absolute;top:0;left:0;pointer-events:none";
    return video;
  }
  const el = document.createElement("div");
  el.style.cssText = "position:absolute;top:0;left:0;pointer-events:none";
  return el;
}
