import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GpuPreviewRenderer } from "../../runtime/gpuPreview/GpuPreviewRenderer";
import type { ResolvedScene } from "../../runtime/resolved";
import { resolve, type ExpressionEvaluator } from "../../runtime/resolve";
import { DomRenderer } from "../../runtime/DomRenderer";
import { collectVideoClipsFromComp } from "../../runtime/videoLookaheadWarmup";
import { collectReferencedAssetIds } from "../../runtime/collectReferencedAssetIds";
import { FontOutlineCache } from "../../runtime/fontOutlineCache";
import {
  ImageAssetCache,
  registerPreviewImageCache,
  evictPreviewMediaAsset,
  isPackedAlphaVideoMeta,
} from "../../runtime/imageAssetCache";
import {
  normalizeFootageQuality,
  normalizePackedPreviewSelection,
  effectivePackedQuality,
  isProxyTier,
  type FootageQuality,
} from "../../runtime/footageQuality";
import { getProxyEntry } from "../../runtime/footagePlayback";
import { webcodecsUnavailableReason } from "../../runtime/webcodecsVideoEncode";
import { HtmlCompPlayer } from "../../runtime/htmlComp";
import { ModuleLoader } from "../../runtime/moduleLoader";
import { IndexedDbFs } from "../../fs/IndexedDbFs";
import { getPreviewExpressionEngine } from "../expressionModuleHub";
import { compositionDir } from "../../core/paths";
import {
  compWithTransformOverride,
  compWithObjectPatch,
  computeFitPan,
  computeFitZoom,
  resolutionProxyScale,
  screenToComp,
  zoomAtCursor,
  type ZoomMode,
} from "../previewViewer";
import {
  loadViewerSettings,
  saveViewerSettings,
  type PreviewViewerSettings,
} from "../previewViewerStorage";
import {
  loadPreviewCacheSettings,
  savePreviewCacheSettings,
  type PreviewCacheSettings,
} from "../previewCacheSettings";
import {
  type PreviewCacheDisplayStatus,
} from "../ramPreview";
import { previewCacheService } from "../previewCacheService";
import { precompRasterService } from "../precompRasterService";
import { compNeedsAutoPreviewCache } from "../previewCompAnalysis";
import { runPreviewFrameClock, runPreviewPlaybackLoop } from "../../runtime/previewPlaybackLoop";
import { PreviewAudioClock, hasPreviewAudioCandidates, previewAudioAssetIds } from "../previewAudioClock";
import {
  computePlaybackSyncState,
  filterPrimaryVideoSamples,
  holdThresholdsForFps,
  initialPlaybackSyncState,
} from "../../runtime/playbackVideoSync";
import { loadAudioBuffer, peekAudioBuffer } from "../audioBufferCache";
import { loadWorkArea } from "../workAreaStorage";
import { currentTimelineComp, selectedObjects, useEditorStore } from "../store";
import { CHECKERBOARD_STYLE } from "../checkerboardStyle";
import type { HtmlComposition, Project, SceneObject, TimelineComposition, Transform } from "../../core/schema";
import { PreviewViewerOverlay } from "./PreviewViewerOverlay";

/** §11.4 play gate: 動画 warm-up 未完了時に再生開始前へ許す最大待ち（best-effort 上限）。 */
const PLAY_GATE_TIMEOUT_MS = 500;

const _previewFs = new IndexedDbFs("mafter-effect-fs");
const _exprEngine = getPreviewExpressionEngine();
const _htmlLoader = new ModuleLoader(_previewFs);
const _htmlPlayer = new HtmlCompPlayer(_htmlLoader);

// §21.1 SMPTE タイムコード（non-drop）
function framesToTimecode(frame: number, fps: number): string {
  const f = Math.max(1, Math.round(fps));
  const ff = ((frame % f) + f) % f;
  const totalSec = Math.floor(frame / f);
  const ss = ((totalSec % 60) + 60) % 60;
  const mm = (Math.floor(totalSec / 60) % 60 + 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const p2 = (n: number) => String(Math.abs(n)).padStart(2, "0");
  return `${p2(hh)}:${p2(mm)}:${p2(ss)}:${p2(ff)}`;
}

const ZOOM_PRESETS: { label: string; mode: ZoomMode; zoom?: number }[] = [
  { label: "Fit", mode: "fit" },
  { label: "Fit ≤100%", mode: "fit100" },
  { label: "100%", mode: "manual", zoom: 1 },
  { label: "50%", mode: "manual", zoom: 0.5 },
  { label: "25%", mode: "manual", zoom: 0.25 },
  { label: "200%", mode: "manual", zoom: 2 },
  { label: "400%", mode: "manual", zoom: 4 },
];

/** 編集が続く間は準備を始めないための待ち時間。 */
const GPU_PREVIEW_PREPARE_DELAY_MS = 150;
const GPU_PREVIEW_HANDOVER_TIMEOUT_MS = 400;

/** 検証用の切り替え（非直列化）。false = 常に DOM 描画、true = GPU の無い環境でも
 * 再生中は GPU 描画、"always" = 停止中も GPU 描画（画の比較用）。 */
function gpuPreviewMode(): unknown {
  return (globalThis as { __mafterGpuPreview?: unknown }).__mafterGpuPreview;
}

const MEDIA_LOADING_NOTICE_MS = 500;

/** asset は名前を持たないので、使っているレイヤーの名前で示す。 */
function videoAssetLabel(project: Project, asset: { id: string; path: string }): string {
  for (const c of project.compositions) {
    if (c.kind !== "timeline") continue;
    const layer = c.objects.find((o) => o.components.some((x) => x.type === "video" && x.props["asset"] === asset.id));
    if (layer) return layer.name;
  }
  return asset.path.split("/").pop() ?? asset.path;
}

export function PreviewPanel() {
  const project = useEditorStore((s) => s.project);
  const compId = useEditorStore((s) => s.currentCompId);
  const frame = useEditorStore((s) => s.currentFrame);
  const setFrame = useEditorStore((s) => s.setFrame);
  const setCurrentComp = useEditorStore((s) => s.setCurrentComp);
  const pluginsVersion = useEditorStore((s) => s.pluginsVersion);
  const selectedIds = useEditorStore((s) => s.selectedObjectIds);
  const updateObject = useEditorStore((s) => s.updateObject);
  const setPreviewOverride = useEditorStore((s) => s.setPreviewOverride);
  const clearPreviewOverride = useEditorStore((s) => s.clearPreviewOverride);
  const boxGizmoEnabled = useEditorStore((s) => s.boxGizmoEnabled);
  const previewQualityEditing = useEditorStore((s) => s.previewQualityEditing);
  const setPreviewQuality = useEditorStore((s) => s.setPreviewQuality);
  const projectRevision = useEditorStore((s) => s.projectRevision);
  const previewOverride = useEditorStore((s) => s.previewOverride);
  const previewCamera = useEditorStore((s) => s.previewCamera);
  const workAreaRevision = useEditorStore((s) => s.workAreaRevision);

  const timelineComps = (project?.compositions ?? []).filter((c) => c.kind === "timeline");

  const isPlaying = useEditorStore((s) => s.isPlaying);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const togglePlay = useEditorStore((s) => s.togglePlay);
  const ensureProxyTier = useEditorStore((s) => s.ensureProxyTier);

  const containerRef = useRef<HTMLDivElement>(null);
  const stageHostRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<DomRenderer | null>(null);
  const fontCacheRef = useRef(new FontOutlineCache());
  const imageCacheRef = useRef(new ImageAssetCache());
  const [loadFailures, setLoadFailures] = useState<ReadonlyMap<string, string>>(new Map());
  const [playbackFailures, setPlaybackFailures] = useState<ReadonlyMap<string, string>>(new Map());
  const [mediaRetry, setMediaRetry] = useState(0);
  const [mediaLoading, setMediaLoading] = useState(false);
  const mediaLoadIdRef = useRef(0);

  useEffect(() => {
    registerPreviewImageCache(imageCacheRef.current);
    return () => registerPreviewImageCache(null);
  }, []);
  const textQualityRef = useRef<"draft" | "precise">("draft");
  const [renderTick, setRenderTick] = useState(0);
  // Phase 0 計測ハーネス（probe-preview-startup.mjs）専用: 起動後最初の renderFrame 反映を
  // scene 内容に依存しない目印として記録する（scene 解決値・挙動には影響しない, INV-1 安全）。
  const firstPreviewRenderMarkedRef = useRef(false);
  const markFirstPreviewRenderOnce = () => {
    if (firstPreviewRenderMarkedRef.current) return;
    firstPreviewRenderMarkedRef.current = true;
    if (typeof performance !== "undefined" && typeof performance.mark === "function") {
      performance.mark("mafter:firstPreviewRender");
    }
  };
  const frameRef = useRef(frame);
  const renderCompRef = useRef<TimelineComposition | null>(null);
  const previewOverrideRef = useRef(previewOverride);
  const previewCameraRef = useRef(previewCamera);
  const draftTransformRef = useRef<Transform | null>(null);
  const isPlayingRef = useRef(isPlaying);
  const playbackConfigRef = useRef({
    fps: 30,
    loopStart: 0,
    loopEnd: 150,
    loop: false,
    draftPlayback: true,
  });
  const draftPlaybackRenderGenRef = useRef(0);
  const evaluatorRef = useRef<ExpressionEvaluator | undefined>(undefined);
  const compEvaluatorsRef = useRef<Map<string, ExpressionEvaluator>>(new Map());
  // §11.4c 再生中だけ使う GPU 描画。undefined = まだ作っていない / null = この環境では使わない。
  const gpuPreviewRef = useRef<GpuPreviewRenderer | null | undefined>(undefined);
  const gpuPreviewProjectRef = useRef<unknown>(null);
  const gpuPreviewShownRef = useRef(false);
  const gpuPreviewScaleRef = useRef(1);
  const cacheOverlayRef = useRef<HTMLImageElement>(null);

  const [viewerSettings, setViewerSettings] = useState<PreviewViewerSettings>(() =>
    loadViewerSettings(compId),
  );
  const [cacheSettings, setCacheSettings] = useState<PreviewCacheSettings>(() => loadPreviewCacheSettings());
  const [autoCacheSession, setAutoCacheSession] = useState(false);
  const [cacheStatus, setCacheStatus] = useState<PreviewCacheDisplayStatus>({ kind: "idle" });
  const [useCachedFrame, setUseCachedFrame] = useState(false);
  const [viewportSize, setViewportSize] = useState({ w: 0, h: 0 });
  const [draftTransform, setDraftTransform] = useState<Transform | null>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [editingFrame, setEditingFrame] = useState(false);
  const [frameInput, setFrameInput] = useState("");

  const comp = currentTimelineComp(project, compId);
  frameRef.current = frame;
  previewOverrideRef.current = previewOverride;
  previewCameraRef.current = previewCamera;
  draftTransformRef.current = draftTransform;
  isPlayingRef.current = isPlaying;

  const selected = useMemo(
    () => (comp && project ? selectedObjects(project, compId, selectedIds) : []),
    [comp, project, compId, selectedIds],
  );
  const primaryObject = selected[0] ?? null;

  const renderComp = useMemo(() => {
    if (!comp) return null;
    let c = comp;
    if (previewOverride) {
      c = compWithObjectPatch(c, previewOverride.objectId, previewOverride.patch);
    }
    if (draftTransform && primaryObject) {
      c = compWithTransformOverride(c, primaryObject.id, draftTransform);
    }
    return c;
  }, [comp, draftTransform, primaryObject?.id, previewOverride]);
  renderCompRef.current = renderComp;

  // §25.7 comp 切替時に設定を読み込む
  useEffect(() => {
    const loaded = loadViewerSettings(compId);
    setViewerSettings(loaded);
    setPreviewQuality(loaded.previewQuality);
    setDraftTransform(null);
  }, [compId, setPreviewQuality]);

  const patchSettings = useCallback(
    (patch: Partial<PreviewViewerSettings>) => {
      setViewerSettings((prev) => {
        const next = { ...prev, ...patch };
        saveViewerSettings(compId, next);
        if (patch.previewQuality) setPreviewQuality(patch.previewQuality);
        return next;
      });
    },
    [compId, setPreviewQuality],
  );

  const patchCacheSettings = useCallback((patch: Partial<PreviewCacheSettings>) => {
    if (patch.enabled === false) {
      setAutoCacheSession(false);
      previewCacheService.getController()?.setAutoCacheSession(false);
    }
    setCacheSettings((prev) => {
      const next = { ...prev, ...patch };
      savePreviewCacheSettings(next);
      if (patch.enabled === false) {
        setUseCachedFrame(false);
        setRenderTick((t) => t + 1);
      }
      return next;
    });
  }, []);

  const effectiveCacheEnabled = cacheSettings.enabled || autoCacheSession;
  const cacheEnabledRef = useRef(effectiveCacheEnabled);
  cacheEnabledRef.current = effectiveCacheEnabled;

  /** §11.4c 停止後、DOM の画が揃ってから GPU の画面を外す（画像の復号待ちで一瞬消えるのを防ぐ）。 */
  const hideGpuPreview = useCallback(async () => {
    const canvas = gpuPreviewRef.current?.canvas;
    if (!canvas?.isConnected) return;
    const images = [...(rendererRef.current?.getRoot()?.querySelectorAll("img") ?? [])].filter((img) => img.src);
    await Promise.race([
      Promise.all(images.map((img) => img.decode().catch(() => { /* 壊れた画像は待たない */ }))),
      new Promise((done) => setTimeout(done, GPU_PREVIEW_HANDOVER_TIMEOUT_MS)),
    ]);
    if (!gpuPreviewShownRef.current) canvas.remove();
  }, []);

  /** §11.4c 1 フレームを描く。再生中で GPU 描画に対応したコンプなら GPU、それ以外は DOM。 */
  const renderLive = useCallback((renderer: DomRenderer, rc: TimelineComposition, scene: ResolvedScene, targetFrame: number) => {
    const gpu = gpuPreviewRef.current;
    const mode = gpuPreviewMode();
    const useGpu = gpu != null && mode !== false && (isPlayingRef.current || mode === "always")
      && previewOverrideRef.current === null && draftTransformRef.current === null && !cacheEnabledRef.current && gpu.canRender(rc);
    gpuPreviewShownRef.current = useGpu;
    if (!useGpu) {
      renderer.renderFrame(scene, targetFrame);
      void hideGpuPreview();
      return;
    }
    renderer.renderMediaOnly(scene, targetFrame);
    gpu.render(rc, scene, targetFrame, gpuPreviewScaleRef.current);
    if (!gpu.canvas.isConnected) containerRef.current?.after(gpu.canvas);
  }, [hideGpuPreview]);

  const performPreviewRender = useCallback(async (targetFrame: number, renderGen?: number) => {
    const isStale = () =>
      renderGen !== undefined && renderGen !== draftPlaybackRenderGenRef.current;

    const rc = renderCompRef.current;
    const renderer = rendererRef.current;
    if (!rc || !renderer || isStale()) return;

    const ram = previewCacheService.getController();
    // previewCamera override（プレビュー視点）が効いている間はキャッシュを使わない・残さない。
    // RAM キャッシュは出力（自動カメラ）フレームのため、override フレームを混ぜると不整合になる。
    const previewCameraOverride = previewCameraRef.current;
    const editingLive =
      previewOverrideRef.current !== null ||
      draftTransformRef.current !== null ||
      previewCameraOverride !== null;
    const preferCache = !editingLive && (ram?.shouldPreferCacheOverlay(isPlayingRef.current) ?? false);
    const resolveCtx = {
      expressions: evaluatorRef.current,
      previewCamera: previewCameraOverride ?? undefined,
    };

    const afterLiveRender = () => {
      if (isStale()) return;
      if (editingLive) return;
      if (isPlayingRef.current) ram?.cachePlaybackFrame(targetFrame);
      else ram?.cacheScrubbedFrame(targetFrame);
      if (!isPlayingRef.current) ram?.startBackgroundBuildIfNeeded();
    };

    if (!preferCache) {
      setUseCachedFrame(false);
      const t0 = performance.now();
      renderLive(renderer, rc, resolve(rc, targetFrame, resolveCtx), targetFrame);
      await renderer.flushRasterEffects();
      if (isStale()) return;
      ram?.recordLiveRenderMs(performance.now() - t0);
      afterLiveRender();
      return;
    }

    const url = await ram?.getCachedBlobUrl(targetFrame);
    if (isStale()) return;
    if (url) {
      if (cacheOverlayRef.current) cacheOverlayRef.current.src = url;
      setUseCachedFrame(true);
      if (isPlayingRef.current) ram?.notePlaybackFrame(true);
      return;
    }
    setUseCachedFrame(false);
    if (cacheOverlayRef.current) cacheOverlayRef.current.removeAttribute("src");
    if (isPlayingRef.current) ram?.notePlaybackFrame(false);
    const t0 = performance.now();
    renderer.renderFrame(
      resolve(rc, targetFrame, { expressions: evaluatorRef.current }),
      targetFrame,
    );
    await renderer.flushRasterEffects();
    if (isStale()) return;
    ram?.recordLiveRenderMs(performance.now() - t0);
    afterLiveRender();
  }, [renderLive]);

  const activateAutoCacheIfNeeded = useCallback(() => {
    const state = useEditorStore.getState();
    const activeComp = currentTimelineComp(state.project, state.currentCompId);
    if (!activeComp || cacheSettings.enabled || autoCacheSession) return;
    if (!compNeedsAutoPreviewCache(activeComp)) return;
    setAutoCacheSession(true);
    previewCacheService.getController()?.setAutoCacheSession(true);
    previewCacheService.updateSettings({ ...cacheSettings, enabled: true });
    previewCacheService.getController()?.startBackgroundBuildIfNeeded();
  }, [autoCacheSession, cacheSettings]);

  const handleTogglePlay = useCallback(() => {
    if (!isPlaying) activateAutoCacheIfNeeded();
    togglePlay();
  }, [activateAutoCacheIfNeeded, isPlaying, togglePlay]);

  const effectiveZoom = useMemo(() => {
    if (!comp || viewportSize.w === 0) return 1;
    if (viewerSettings.zoomMode === "fit") {
      return computeFitZoom(viewportSize.w, viewportSize.h, comp.width, comp.height);
    }
    if (viewerSettings.zoomMode === "fit100") {
      return computeFitZoom(viewportSize.w, viewportSize.h, comp.width, comp.height, true);
    }
    return viewerSettings.viewZoom;
  }, [comp, viewportSize, viewerSettings.zoomMode, viewerSettings.viewZoom]);

  const effectivePan = useMemo(() => {
    if (!comp || viewportSize.w === 0) return { x: 0, y: 0 };
    if (viewerSettings.zoomMode === "fit" || viewerSettings.zoomMode === "fit100") {
      return computeFitPan(viewportSize.w, viewportSize.h, comp.width, comp.height, effectiveZoom);
    }
    return viewerSettings.viewPan;
  }, [comp, effectiveZoom, viewportSize, viewerSettings.zoomMode, viewerSettings.viewPan]);

  const proxyScale = resolutionProxyScale(viewerSettings.resolutionProxy);
  const effectiveTextQuality =
    previewQualityEditing ? "draft" : viewerSettings.previewQuality;

  const workArea = useMemo(
    () => (comp ? loadWorkArea(comp.id, comp.duration) : { inPoint: 0, outPoint: 1 }),
    [comp, workAreaRevision],
  );
  const workAreaIn = workArea.inPoint;
  const workAreaOut = workArea.outPoint;

  // §28 RAM Preview（共有サービス）
  useEffect(() => {
    previewCacheService.init(_previewFs, cacheSettings);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const effective = { ...cacheSettings, enabled: effectiveCacheEnabled };
    previewCacheService.updateSettings(effective);
    previewCacheService.getController()?.setAutoCacheSession(autoCacheSession);
  }, [cacheSettings, autoCacheSession, effectiveCacheEnabled]);

  useEffect(() => {
    if (!project || !comp) {
      previewCacheService.updateConfig(null);
      return;
    }
    previewCacheService.updateConfig({
      project,
      comp,
      projectRevision,
      quality: effectiveTextQuality,
      proxy: viewerSettings.resolutionProxy,
      proxyScale,
      workArea,
    });
  }, [project, comp, projectRevision, effectiveTextQuality, viewerSettings.resolutionProxy, proxyScale, workArea]);

  // §28.11 precomp comp 単位ラスターキャッシュ — 共有 store を使うよう設定。
  useEffect(() => {
    const store = previewCacheService.getStore();
    if (!project || !store) {
      precompRasterService.configure(null);
      return;
    }
    precompRasterService.configure({
      project,
      fs: _previewFs,
      store,
      quality: effectiveTextQuality,
      proxyScale,
    });
  }, [project, effectiveTextQuality, proxyScale, effectiveCacheEnabled]);

  useEffect(() => {
    const tick = () => {
      setCacheStatus(previewCacheService.getController()?.getDisplayStatus(isPlaying) ?? { kind: "idle" });
    };
    tick();
    const id = window.setInterval(tick, 200);
    return () => window.clearInterval(id);
  }, [isPlaying, frame, projectRevision, renderTick, effectiveCacheEnabled]);

  useEffect(() => {
    if (!isPlaying || !comp) return;
    activateAutoCacheIfNeeded();
  }, [isPlaying, comp, activateAutoCacheIfNeeded]);

  // §28.4 — 再生中は bake 休止、停止後に再開（Timeline / Space 含む全 play 入口）。
  useEffect(() => {
    previewCacheService.getController()?.setPlaybackActive(isPlaying);
    return () => {
      previewCacheService.getController()?.setPlaybackActive(false);
    };
  }, [isPlaying]);

  // mount/remount renderer when comp changes
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !comp) return;
    const r = new DomRenderer();
    r.setHtmlPlayer(_htmlPlayer);
    r.setFontCache(fontCacheRef.current);
    r.setImageCache(imageCacheRef.current);
    r.setFrameRenderCache(
      effectiveCacheEnabled ? previewCacheService.getFrameRenderCache() : null,
    );
    r.setNestedCompRasterizer(
      effectiveCacheEnabled ? precompRasterService.rasterizer : null,
    );
    r.setTextQuality(textQualityRef.current);
    r.setPreviewRenderOptions({});
    r.mount(el, comp);
    rendererRef.current = r;
    return () => {
      r.dispose();
      rendererRef.current = null;
    };
    // NOTE: effectiveCacheEnabled は依存に入れない。キャッシュの付け外しで DomRenderer を
    // 作り直すと DOM が空になり（`r.dispose()` → `new DomRenderer()`）、再生中は下の render
    // effect が draftPlaybackActive で早期 return するため再描画されず「プレビューが全部消える」
    // 回帰になる。キャッシュ有効/無効の再配線は下の setFrameRenderCache/setNestedCompRasterizer
    // effect が担うので、レンダラ自体を作り直す必要はない。
  }, [comp?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    rendererRef.current?.setFrameRenderCache(
      effectiveCacheEnabled ? previewCacheService.getFrameRenderCache() : null,
    );
    rendererRef.current?.setNestedCompRasterizer(
      effectiveCacheEnabled ? precompRasterService.rasterizer : null,
    );
  }, [effectiveCacheEnabled]);

  useEffect(() => {
    if (!comp) return;
    const htmlComps = (project?.compositions ?? []).filter(
      (c): c is HtmlComposition => c.kind === "html",
    );
    rendererRef.current?.setHtmlComps(new Map(htmlComps.map((c) => [c.id, c])));
    const timelineCompsForNesting = (project?.compositions ?? []).filter(
      (c): c is TimelineComposition => c.kind === "timeline" && c.id !== comp?.id,
    );
    rendererRef.current?.setTimelineComps(new Map(timelineCompsForNesting.map((c) => [c.id, c])));
    // §23.3b: ネスト comp は renderNestedComp が自前で resolve() するため、各 comp の expression を
    // 評価できるよう comp 固有の evaluator を用意して DomRenderer に注入する（無いと nested 内の
    // expression が静的化し opacity/effect param も動かない）。
    const allTimelineComps = (project?.compositions ?? []).filter(
      (c): c is TimelineComposition => c.kind === "timeline",
    );
    const liveComp = (c: TimelineComposition): TimelineComposition =>
      (useEditorStore.getState().project?.compositions.find(
        (x) => x.id === c.id && x.kind === "timeline",
      ) as TimelineComposition | undefined) ?? c;
    const makeLiveEvaluator = (c: TimelineComposition) =>
      _exprEngine.makeEvaluator(c, () => liveComp(c));
    void Promise.all([
      Promise.all(allTimelineComps.map((c) => _exprEngine.prepare(c))).then(() => {
        evaluatorRef.current = makeLiveEvaluator(comp);
        compEvaluatorsRef.current = new Map(allTimelineComps.map((c) => [c.id, makeLiveEvaluator(c)]));
        rendererRef.current?.setCompEvaluators(compEvaluatorsRef.current);
      }),
      _htmlPlayer.prepare(htmlComps, (id) => `${compositionDir(id)}/script.js`),
    ]).then(() => setRenderTick((t) => t + 1));
  }, [comp?.id, project]); // eslint-disable-line react-hooks/exhaustive-deps

  // §11.4 異なるアセット間カット境界の先読み warm-up — comp 内 video クリップ一覧を DomRenderer へ。
  useEffect(() => {
    const resolveComp = (id: string) =>
      project?.compositions.find((c): c is TimelineComposition => c.kind === "timeline" && c.id === id);
    rendererRef.current?.setVideoLookaheadClips(comp ? collectVideoClipsFromComp(comp, resolveComp) : null);
  }, [comp, project?.compositions]);

  useEffect(() => {
    setRenderTick((t) => t + 1);
  }, [pluginsVersion]);

  // §26.4 asset フォントを preload
  useEffect(() => {
    if (!project) return;
    // プレビュー専用: 画像を comp 解像度（長辺）まで縮小して読み込む（重い base64/再デコードを回避）。
    const proxyMaxDim = comp ? Math.max(comp.width, comp.height) : undefined;
    // §Phase3: 現在表示中の comp が参照する asset を優先ロード（起動時の初期表示前倒し）。
    const priorityAssetIds = comp ? collectReferencedAssetIds(project, comp.id) : undefined;
    const showLoaded = () => {
      rendererRef.current?.invalidateNestedResources();
      setRenderTick((t) => t + 1);
    };
    const loadId = ++mediaLoadIdRef.current;
    // 編集のたびに通るので、すぐ終わる読み込みでは表示しない。
    const notice = window.setTimeout(() => setMediaLoading(true), MEDIA_LOADING_NOTICE_MS);
    void Promise.all([
      fontCacheRef.current.loadFromProject(project, _previewFs),
      imageCacheRef.current.loadFromProject(project, _previewFs, { proxyMaxDim, priorityAssetIds, onVideoReady: showLoaded }),
    ]).finally(() => {
      window.clearTimeout(notice);
      if (loadId === mediaLoadIdRef.current) setMediaLoading(false);
    }).then(() => {
      setLoadFailures(new Map(imageCacheRef.current.getVideoFailures()));
      rendererRef.current?.invalidateNestedResources();
      setRenderTick((t) => t + 1);
    });
  }, [project, comp?.width, comp?.height, mediaRetry]); // eslint-disable-line react-hooks/exhaustive-deps

  // §11.4 読み込めても再生できない動画（ブラウザが対応しない形式など）。error は bubble しないので capture で受ける。
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const onError = (e: Event) => {
      const video = e.target;
      if (!(video instanceof HTMLVideoElement) || !video.error || !video.getAttribute("src")) return;
      const assetId = video.dataset.mafterVideoAsset;
      if (!assetId) return;
      setPlaybackFailures((prev) => prev.has(assetId) ? prev : new Map(prev).set(assetId, "このブラウザで再生できない形式か、読み込みに失敗しました"));
    };
    const onLoaded = (e: Event) => {
      const assetId = e.target instanceof HTMLVideoElement ? e.target.dataset.mafterVideoAsset : undefined;
      if (!assetId) return;
      setPlaybackFailures((prev) => prev.has(assetId) ? new Map([...prev].filter(([id]) => id !== assetId)) : prev);
    };
    root.addEventListener("error", onError, true);
    root.addEventListener("loadeddata", onLoaded, true);
    return () => {
      root.removeEventListener("error", onError, true);
      root.removeEventListener("loadeddata", onLoaded, true);
    };
  }, [comp?.id]);

  const mediaFailures = useMemo(() => (project?.assets ?? []).flatMap((a) => {
    const reason = loadFailures.get(a.id) ?? playbackFailures.get(a.id);
    return a.kind === "video" && reason ? [{ id: a.id, name: videoAssetLabel(project!, a), reason }] : [];
  }), [project, loadFailures, playbackFailures]);

  const retryFailedMedia = () => {
    for (const f of mediaFailures) imageCacheRef.current.evictAsset(f.id);
    setPlaybackFailures(new Map());
    setMediaRetry((n) => n + 1);
  };

  // §11.4c GPU 描画の準備。shader の生成と画像の転送を、再生前の手が空いているときに済ませる。
  // renderTick は、評価器・フォント・画像の読み込みが終わるたびに進む。
  useEffect(() => {
    if (!project || !comp) return;
    // 再生中は、編集されたときだけ素材を差し替える（毎回だと文字の作り直しで止まる）。
    if (isPlaying && gpuPreviewProjectRef.current === project) return;
    const handle = window.setTimeout(() => {
      gpuPreviewProjectRef.current = project;
      if (gpuPreviewRef.current?.lost) {
        gpuPreviewRef.current.dispose();
        gpuPreviewRef.current = undefined;
      }
      if (gpuPreviewRef.current === undefined) {
        gpuPreviewRef.current = GpuPreviewRenderer.create(gpuPreviewMode() !== undefined);
      }
      const gpu = gpuPreviewRef.current;
      if (!gpu) return;
      gpu.setSources({
        images: imageCacheRef.current,
        fonts: fontCacheRef.current,
        comps: new Map(project.compositions.flatMap((c) => (c.kind === "timeline" ? [[c.id, c] as const] : []))),
        evaluators: compEvaluatorsRef.current,
        textQuality: effectiveTextQuality,
        videoAt: (path) => rendererRef.current?.mediaVideoAt(path) ?? null,
      });
      gpu.canRender(comp);
    }, isPlaying ? 0 : GPU_PREVIEW_PREPARE_DELAY_MS);
    return () => window.clearTimeout(handle);
  }, [project, comp, isPlaying, renderTick, effectiveTextQuality]);

  useEffect(() => () => {
    gpuPreviewRef.current?.dispose();
    gpuPreviewRef.current = undefined;
  }, []);

  textQualityRef.current = effectiveTextQuality;
  useEffect(() => {
    rendererRef.current?.setTextQuality(effectiveTextQuality);
    setRenderTick((t) => t + 1);
  }, [effectiveTextQuality]);

  // pixelStretch 動的解像度: プレビューの実効表示スケール(zoom×dpr)を DomRenderer へ渡し、
  // 拡大表示(>1)で live displacement のマップをデバイス解像度に細分化してスパイクを消す。
  // 縮小(<1)は stage の will-change(ネイティブ→GPU 縮小)側で処理するため 1 にクランプ。
  useEffect(() => {
    const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    rendererRef.current?.setRenderScale(Math.max(1, effectiveZoom) * dpr);
    // §5.5f-2: 縮小表示では画面に出る画素数だけ 3D text を描く。ズーム中に毎回作り直さないよう 1/8 刻みで切り上げる。
    const pixelScale = Math.min(1, Math.ceil(effectiveZoom * 8) / 8) * dpr;
    rendererRef.current?.setGeom3DPreviewMode({ merge: true, pixelScale });
    gpuPreviewScaleRef.current = pixelScale;
    setRenderTick((t) => t + 1);
  }, [effectiveZoom, comp?.id]);

  // undo/redo 等で project が差し替わったら draft を捨てて DomRenderer を必ず再描画
  useEffect(() => {
    setDraftTransform(null);
    setRenderTick((t) => t + 1);
  }, [projectRevision]);

  useEffect(() => {
    setRenderTick((t) => t + 1);
  }, [previewOverride]);

  const editingLive = previewOverride !== null || draftTransform !== null || previewCamera !== null;
  const draftPlaybackActive = isPlaying && effectiveTextQuality === "draft" && !editingLive;

  // previewVideoPlayback / holdLastRaster の点火は play 開始 async（barrier→render→clock）が正本。
  // この effect は停止・編集オーバーレイ時にフラグを下ろす専用（点火レース防止）。
  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    if (!isPlaying || editingLive) {
      renderer.setPreviewRenderOptions({
        holdLastRaster: false,
        previewVideoPlayback: false,
      });
    }
  }, [isPlaying, editingLive]);

  // render on frame / project / draft transform (§28: scrub=live 初回、表示後キャッシュ・再訪問は cache 可)
  useEffect(() => {
    if (!renderComp || !rendererRef.current) return;
    if (draftPlaybackActive) return;

    const ram = previewCacheService.getController();
    const preferCache = !editingLive && (ram?.shouldPreferCacheOverlay(isPlayingRef.current) ?? false);

    const afterLiveRender = () => {
      if (editingLive) return;
      if (isPlaying) ram?.cachePlaybackFrame(frame);
      else ram?.cacheScrubbedFrame(frame);
      if (!isPlaying) ram?.startBackgroundBuildIfNeeded();
    };

    if (!preferCache) {
      setUseCachedFrame(false);
      const t0 = performance.now();
      renderLive(
        rendererRef.current,
        renderComp,
        resolve(renderComp, frame, {
          expressions: evaluatorRef.current,
          previewCamera: previewCamera ?? undefined,
        }),
        frame,
      );
      markFirstPreviewRenderOnce();
      void rendererRef.current.flushRasterEffects().then(() => {
        ram?.recordLiveRenderMs(performance.now() - t0);
        afterLiveRender();
      });
      return;
    }

    let cancelled = false;
    void (async () => {
      const url = await ram?.getCachedBlobUrl(frame);
      if (cancelled) return;
      if (url) {
        if (cacheOverlayRef.current) cacheOverlayRef.current.src = url;
        setUseCachedFrame(true);
        if (isPlaying) ram?.notePlaybackFrame(true);
        return;
      }
      setUseCachedFrame(false);
      if (cacheOverlayRef.current) cacheOverlayRef.current.removeAttribute("src");
      if (isPlaying) ram?.notePlaybackFrame(false);
      const t0 = performance.now();
      rendererRef.current!.renderFrame(
        resolve(renderComp, frame, {
          expressions: evaluatorRef.current,
          previewCamera: previewCamera ?? undefined,
        }),
        frame,
      );
      markFirstPreviewRenderOnce();
      await rendererRef.current!.flushRasterEffects();
      ram?.recordLiveRenderMs(performance.now() - t0);
      afterLiveRender();
    })();

    return () => {
      cancelled = true;
    };
  }, [renderComp, frame, renderTick, projectRevision, isPlaying, previewOverride, previewCamera, draftTransform, effectiveCacheEnabled, draftPlaybackActive, editingLive, renderLive]);

  playbackConfigRef.current = {
    fps: comp?.fps ?? 30,
    loopStart: workAreaIn,
    loopEnd: workAreaOut,
    loop: viewerSettings.loop,
    draftPlayback: draftPlaybackActive,
  };

  // §25.6 / §28 / §27.12 / §11.5 再生ループ。
  // 音声レイヤーがあれば AudioContext をマスタークロックにして音と frame を同期させる（無ければ従来 rAF）。
  // Draft=直接 render、Best=frame clock + React effect。
  // §11.4: barrier（実要素 seek）→ previewVideoPlayback 点火 + 1 回 render（play()）→ clock。
  // 再生中は双方向ゲート: 映像遅れ→timeline hold / 映像先行→video pause。
  useEffect(() => {
    if (!isPlaying || !comp || editingLive) return;

    const cfg = playbackConfigRef.current;
    const renderFrame = cfg.draftPlayback
      ? (f: number) => {
          const gen = ++draftPlaybackRenderGenRef.current;
          return performPreviewRender(f, gen);
        }
      : undefined;

    let cancelled = false;
    let stop: (() => void) | null = null;
    let syncState = initialPlaybackSyncState();
    const thresholds = holdThresholdsForFps(cfg.fps);

    const applyPlaybackSync = (): boolean => {
      const renderer = rendererRef.current;
      if (!renderer) return false;
      const samples = filterPrimaryVideoSamples(renderer.sampleMountedVideoClocks());
      syncState = computePlaybackSyncState(
        syncState,
        samples,
        thresholds,
        performance.now(),
      );
      renderer.setPreviewRenderOptions({ timelineRunsFree: syncState.holdGaveUp });
      if (syncState.holdTimeline) renderer.syncHeldVideos(cfg.fps);
      return syncState.holdTimeline;
    };

    const startRafClock = () => {
      if (cfg.draftPlayback) {
        return runPreviewPlaybackLoop({
          fps: cfg.fps,
          loopStart: cfg.loopStart,
          loopEnd: cfg.loopEnd,
          loop: cfg.loop,
          initialFrame: frameRef.current,
          onFrameChange: (f) => setFrame(f),
          onPlaybackEnd: () => setPlaying(false),
          shouldHold: applyPlaybackSync,
          renderFrame: (f) => {
            const gen = ++draftPlaybackRenderGenRef.current;
            return performPreviewRender(f, gen);
          },
        });
      }
      return runPreviewFrameClock({
        fps: cfg.fps,
        loopStart: cfg.loopStart,
        loopEnd: cfg.loopEnd,
        loop: cfg.loop,
        initialFrame: frameRef.current,
        onFrameChange: (f) => setFrame(f),
        onPlaybackEnd: () => setPlaying(false),
        shouldHold: applyPlaybackSync,
      });
    };

    // §11.5 音声候補があれば音声マスター。実際に鳴らせる音声が無ければ prepare() が false → rAF。
    const createAudioClock = (): PreviewAudioClock | null => {
      if (!project || !hasPreviewAudioCandidates(comp, project)) return null;
      return new PreviewAudioClock(project, comp, _previewFs, {
        fps: cfg.fps,
        loopStart: cfg.loopStart,
        loopEnd: cfg.loopEnd,
        loop: cfg.loop,
        initialFrame: frameRef.current,
        onFrameChange: (f) => setFrame(f),
        onPlaybackEnd: () => setPlaying(false),
        renderFrame,
        getComp: () => renderCompRef.current ?? comp,
      });
    };

    const startPlaybackSynced = async (): Promise<void> => {
      const renderer = rendererRef.current;
      const audioClock = createAudioClock();
      stop = () => audioClock?.stop();
      const [, audioReady] = await Promise.all([
        renderer?.syncMountedVideosForPlay(cfg.fps, PLAY_GATE_TIMEOUT_MS).catch(() => false),
        audioClock?.prepare().catch(() => false) ?? false,
      ]);
      if (cancelled) {
        audioClock?.stop();
        return;
      }
      renderer?.setPreviewRenderOptions({
        // 音声を抽出済みの video は <video> を持続ミュートし、二重発音を防ぐ。
        persistentlyMutedVideoIds: audioReady && audioClock ? audioClock.getMutedVideoObjectIds() : null,
        timelineRunsFree: audioReady,
        previewVideoPlayback: true,
        holdLastRaster: true,
        loop: {
          enabled: cfg.loop,
          loopStart: cfg.loopStart,
          loopEnd: cfg.loopEnd,
        },
      });
      const f = frameRef.current;
      const gen = ++draftPlaybackRenderGenRef.current;
      await performPreviewRender(f, gen).catch(() => {
        /* best-effort: clock は開始する */
      });
      if (cancelled) return;
      if (audioReady && audioClock) audioClock.start();
      else stop = startRafClock();
    };

    void startPlaybackSynced();

    return () => {
      cancelled = true;
      stop?.();
      rendererRef.current?.setPreviewRenderOptions({ persistentlyMutedVideoIds: null, timelineRunsFree: false });
    };
  }, [isPlaying, comp?.id, draftPlaybackActive, editingLive, setFrame, setPlaying, performPreviewRender, project]);

  // §11.5: 編集中 comp の音声（audio レイヤー・動画の内蔵音声・ネスト comp 内）を decode して
  // メモリ常駐させ、再生ボタンで decode 待ちなく発音できるようにする。1 本ずつ・再生中は始めない。
  useEffect(() => {
    if (!project || !comp || isPlaying) return;
    let cancelled = false;
    void (async () => {
      for (const assetId of previewAudioAssetIds(comp, project)) {
        if (cancelled) return;
        const asset = project.assets.find((a) => a.id === assetId);
        if (!asset || peekAudioBuffer(assetId)) continue;
        await loadAudioBuffer(assetId, () => _previewFs.read(asset.path)).catch(() => { /* 失敗は再生時に再試行 */ });
      }
    })();
    return () => { cancelled = true; };
  }, [project, comp?.id, comp?.objects, isPlaying]);

  // §11.4: 編集中 comp に動画レイヤーがあれば、idle 中に <video> を現フレームへ seek + decode
  // まで warm-up しておく（音声プリロード §11.5 と対）。Play 直後の「動画だけ遅れて登場」を防ぐ。
  // 対象は編集中 comp の enabled video のみ（プロジェクト全体は対象外）。export 経路は不変（INV-2）。
  useEffect(() => {
    if (!project || !comp || isPlaying) return;
    const hasVideo = comp.objects.some(
      (o) => o.enabled && o.components.some((c) => c.type === "video"),
    );
    if (!hasVideo) return;
    const renderer = rendererRef.current;
    if (!renderer) return;
    const fps = comp.fps;
    const run = (): void => {
      void renderer.primeMountedVideos(fps).catch(() => { /* 失敗は再生時に再試行 */ });
    };
    const ric = (window as Window & { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    if (ric) {
      const handle = ric(run);
      const cancel = (window as Window & { cancelIdleCallback?: (h: number) => void })
        .cancelIdleCallback;
      return () => cancel?.(handle);
    }
    const handle = window.setTimeout(run, 200);
    return () => window.clearTimeout(handle);
  }, [project, comp?.id, comp?.objects, renderTick, frame, isPlaying]);

  // §16.2b: 編集中 comp に packed alpha 動画レイヤーがあれば、idle 中に preview 用縮小 proxy を
  // 事前生成しておく（decode-bound 回避・上の動画 warm-up と対）。既に meta.proxies[tier] があれば
  // 対象から外す（evict のたびに再読込が走るのを防ぐ）。export 経路は非対象（exportStep=true は
  // 常に original を使うため effectivePackedQuality がここと同じ tier を選ぶことはない）。
  useEffect(() => {
    if (!project || !comp || isPlaying) return;
    // WebCodecs 非対応環境では proxy 生成が必ず失敗する。試行自体を止める（下の
    // VideoComponentFields 側の警告バナーが原本画質のままである旨をユーザーに伝える）。
    if (webcodecsUnavailableReason()) return;
    const packedTargets: { assetId: string; tier: FootageQuality }[] = [];
    for (const obj of comp.objects) {
      if (!obj.enabled) continue;
      const videoComp = obj.components.find((c) => c.type === "video");
      const assetId = videoComp?.props["asset"];
      if (typeof assetId !== "string" || assetId === "") continue;
      const asset = project.assets.find((a) => a.id === assetId);
      if (!asset || !isPackedAlphaVideoMeta(asset.meta)) continue;
      const previewSelection = normalizePackedPreviewSelection(videoComp?.props["footageQuality"]);
      const exportQuality = normalizeFootageQuality(videoComp?.props["packedExportQuality"]);
      const tier = effectivePackedQuality(previewSelection, { exportStep: false, exportQuality });
      if (!isProxyTier(tier)) continue;
      if (getProxyEntry(asset, tier)) continue; // 生成済み
      packedTargets.push({ assetId, tier });
    }
    if (packedTargets.length === 0) return;
    const run = (): void => {
      for (const { assetId, tier } of packedTargets) {
        // §16.2b: 生成「前」に evict しない — 生成は数十秒かかることがあり、先に evict すると
        // その間（さらに生成失敗時は永久に）このレイヤーが再生できる URL を一切持たなくなり、
        // 透明表示のまま固まる（WebCodecs 非対応環境で顕在化・実機で確認済みのバグ）。
        // 原本は既にロード済みのままにしておき、生成成功後だけ evict + 明示リロードで
        // meta.proxies を拾わせる（PackedPreviewQualitySelect と同じ安全な手順）。
        void ensureProxyTier(assetId, tier).then((ok) => {
          if (!ok) return;
          // §16.2b: ImageAssetCache の byPath キャッシュは既存 asset をヒットすると
          // loadProxiesFromFs を再実行しない（Phase3 バッチロード最適化）ため、生成完了後に
          // evict + 明示リロードしないと新しい proxy が preview に一切反映されない。
          evictPreviewMediaAsset(assetId);
          const latestProject = useEditorStore.getState().project;
          if (!latestProject) return;
          const latestComp = currentTimelineComp(latestProject, useEditorStore.getState().currentCompId);
          const proxyMaxDim = latestComp ? Math.max(latestComp.width, latestComp.height) : undefined;
          const priorityAssetIds = latestComp
            ? collectReferencedAssetIds(latestProject, latestComp.id)
            : undefined;
          void imageCacheRef.current
            .loadFromProject(latestProject, _previewFs, { proxyMaxDim, priorityAssetIds })
            .then(() => setRenderTick((t) => t + 1));
        });
      }
    };
    const ric = (window as Window & { requestIdleCallback?: (cb: () => void) => number })
      .requestIdleCallback;
    if (ric) {
      const handle = ric(run);
      const cancel = (window as Window & { cancelIdleCallback?: (h: number) => void })
        .cancelIdleCallback;
      return () => cancel?.(handle);
    }
    const handle = window.setTimeout(run, 200);
    return () => window.clearTimeout(handle);
  }, [project, comp?.id, comp?.objects, isPlaying, ensureProxyTier]);

  // §25.2 解像度プロキシ: DomRenderer のラスタ解像度のみ変更（INV-2 scene 値不変）
  useEffect(() => {
    if (!comp || !rendererRef.current) return;
    const pw = Math.max(1, Math.round(comp.width * proxyScale));
    const ph = Math.max(1, Math.round(comp.height * proxyScale));
    rendererRef.current.resize(pw, ph);
    if (containerRef.current) {
      containerRef.current.style.width = `${pw}px`;
      containerRef.current.style.height = `${ph}px`;
      containerRef.current.style.transform = proxyScale < 1 ? `scale(${1 / proxyScale})` : "none";
      containerRef.current.style.transformOrigin = "0 0";
    }
  }, [comp?.width, comp?.height, proxyScale]);

  // §5.6 comp 背景色をライブ反映（mount 後の編集で DomRenderer root を更新）。
  // 未設定（透明）は root 背景をクリアし、背後の stage（チェッカー/黒）を見せる。
  useEffect(() => {
    const root = rendererRef.current?.getRoot();
    if (!root) return;
    const c = comp?.background;
    root.style.background = c
      ? `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${c.a})`
      : "";
  }, [comp?.background, comp?.id, renderTick]);

  // viewport / host rect observer
  useEffect(() => {
    const fit = fitRef.current;
    const host = stageHostRef.current;
    if (!fit) return;
    const apply = () => {
      setViewportSize({ w: fit.clientWidth, h: fit.clientHeight });
      const r = host?.getBoundingClientRect();
      if (r) setHostRect({ left: r.left, top: r.top });
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(fit);
    if (host) ro.observe(host);
    window.addEventListener("scroll", apply, true);
    return () => {
      ro.disconnect();
      window.removeEventListener("scroll", apply, true);
    };
  }, []);

  // §25.1 Ctrl+ホイールズーム / スペース+パン
  useEffect(() => {
    const fit = fitRef.current;
    if (!fit || !comp) return;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const host = stageHostRef.current?.getBoundingClientRect();
      if (!host) return;
      const cursor = screenToComp(e.clientX, e.clientY, host, effectiveZoom, effectivePan);
      const factor = Math.pow(1.1, -e.deltaY / 100);
      const z = zoomAtCursor(effectiveZoom, effectivePan, cursor, factor);
      patchSettings({ zoomMode: "manual", viewZoom: z.viewZoom, viewPan: z.viewPan });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat) {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
        e.preventDefault();
        setSpaceHeld(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceHeld(false);
    };

    fit.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      fit.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [comp, effectiveZoom, effectivePan, patchSettings]);

  // §25.6 フレームステップ（←→）
  useEffect(() => {
    if (!comp) return;
    const duration = comp.duration;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setFrame(Math.max(0, frame - (e.shiftKey ? 10 : 1)));
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        setFrame(Math.min(duration - 1, frame + (e.shiftKey ? 10 : 1)));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [comp, frame, setFrame]);

  const [hostRect, setHostRect] = useState({ left: 0, top: 0 });

  const handlePan = useCallback(
    (pan: { x: number; y: number }) => {
      patchSettings({ zoomMode: "manual", viewPan: pan });
    },
    [patchSettings],
  );

  const handleCommitTransform = useCallback(
    (transform: Transform, label: string) => {
      if (!primaryObject) return;
      updateObject(primaryObject.id, { transform }, label);
      setDraftTransform(null);
    },
    [primaryObject, updateObject],
  );

  // §26.3.3 ボックスリサイズ: ライブは previewOverride、確定は updateObject。
  const handleComponentPreview = useCallback(
    (patch: Partial<SceneObject>) => {
      if (!primaryObject) return;
      setPreviewOverride({ objectId: primaryObject.id, patch });
    },
    [primaryObject, setPreviewOverride],
  );
  const handleComponentCommit = useCallback(
    (patch: Partial<SceneObject>, label: string) => {
      if (!primaryObject) return;
      updateObject(primaryObject.id, patch, label);
      clearPreviewOverride();
    },
    [primaryObject, updateObject, clearPreviewOverride],
  );

  const fps = comp?.fps ?? 30;
  const timecode = framesToTimecode(frame, fps);
  const zoomPercent = Math.round(effectiveZoom * 100);

  const beginSpacePan = (e: React.MouseEvent) => {
    if (!spaceHeld || e.button !== 0) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY };
    const startPan = { ...effectivePan };
    const move = (ev: MouseEvent) => {
      const dx = (ev.clientX - start.x) / effectiveZoom;
      const dy = (ev.clientY - start.y) / effectiveZoom;
      patchSettings({ zoomMode: "manual", viewPan: { x: startPan.x + dx, y: startPan.y + dy } });
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", background: "#1a1a1a" }}>
      {/* §20.3 composition tabs */}
      <div style={{ display: "flex", alignItems: "stretch", gap: 1, background: "#161616", borderBottom: "1px solid #333", flexShrink: 0, overflowX: "auto" }}>
        {timelineComps.map((c) => {
          const active = c.id === compId;
          return (
            <button
              key={c.id}
              onClick={() => setCurrentComp(c.id)}
              title={`${c.name} — ${c.width}×${c.height} @ ${c.fps}fps`}
              style={{
                background: active ? "#1a1a1a" : "#202020",
                border: "none",
                borderTop: active ? "2px solid #4a8acf" : "2px solid transparent",
                borderRight: "1px solid #333",
                color: active ? "#cfe6ff" : "#888",
                padding: "3px 12px",
                cursor: "pointer",
                fontSize: 11,
                whiteSpace: "nowrap",
              }}
            >
              ▦ {c.name}
            </button>
          );
        })}
      </div>

      {mediaFailures.length > 0 && (
        <div role="alert" data-testid="media-failures" style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 8px", background: "#4a2020", color: "#ffd0d0", fontSize: 11, flexShrink: 0 }}>
          <span style={{ flex: 1 }}>
            表示できない動画があります: {mediaFailures.map((f) => `${f.name}（${f.reason}）`).join("、")}
          </span>
          <button onClick={retryFailedMedia} style={btnStyle}>読み込み直す</button>
        </div>
      )}

      {/* §25.1 / §25.6 toolbar */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 8px", background: "#222", borderBottom: "1px solid #333", flexShrink: 0, flexWrap: "wrap" }}>
        <button onClick={handleTogglePlay} style={btnStyle} title="再生/停止">{isPlaying ? "⏸" : "▶"}</button>
        <button onClick={() => setFrame(0)} style={btnStyle} title="先頭へ">⏮</button>
        <button onClick={() => setFrame(Math.max(0, frame - 1))} style={btnStyle} title="1フレーム前">◀</button>
        <button onClick={() => setFrame(Math.min((comp?.duration ?? 1) - 1, frame + 1))} style={btnStyle} title="1フレーム後">▶|</button>
        <button onClick={() => comp && setFrame(comp.duration - 1)} style={btnStyle} title="末尾へ">⏭</button>
        <button
          onClick={() => patchSettings({ loop: !viewerSettings.loop })}
          style={{ ...btnStyle, background: viewerSettings.loop ? "#2a4a2a" : "#333" }}
          title="ループ"
        >
          🔁
        </button>

        {mediaLoading && (
          <span data-testid="media-loading" style={{ fontSize: 11, color: "#cc6" }}>動画を読み込み中…</span>
        )}

        {editingFrame ? (
          <input
            autoFocus
            value={frameInput}
            onChange={(e) => setFrameInput(e.target.value)}
            onBlur={() => {
              const n = parseInt(frameInput, 10);
              if (Number.isFinite(n) && comp) setFrame(Math.max(0, Math.min(comp.duration - 1, n)));
              setEditingFrame(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") setEditingFrame(false);
            }}
            style={{ width: 56, fontSize: 11, background: "#111", border: "1px solid #555", color: "#ccc", padding: "1px 4px" }}
          />
        ) : (
          <span
            onClick={() => { setFrameInput(String(frame)); setEditingFrame(true); }}
            style={{ fontSize: 11, color: "#7fb8f0", fontVariantNumeric: "tabular-nums", cursor: "text" }}
            title="クリックで frame 入力"
          >
            {timecode}
          </span>
        )}
        <span
          style={{
            fontSize: 10,
            color: "#666",
            fontVariantNumeric: "tabular-nums",
            display: "inline-block",
            minWidth: (String(Math.max(0, (comp?.duration ?? 1) - 1)).length + 1) * 6,
          }}
        >
          F{frame}
        </span>

        <span style={{ color: "#444" }}>|</span>

        <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
          <button
            onClick={() => {
              const next = viewerSettings.previewQuality === "draft" ? "precise" : "draft";
              patchSettings({ previewQuality: next });
            }}
            style={{
              ...btnStyle,
              background: viewerSettings.previewQuality === "precise" ? "#2a3a4a" : "#333",
              fontSize: 10,
              padding: "2px 5px",
            }}
            title="§26.4 テキスト品質: 軽量(DOM) / 厳密(SVGアウトライン)"
          >
            {viewerSettings.previewQuality === "precise" ? "Best" : "Draft"}
          </button>

          <select
            value={viewerSettings.zoomMode === "manual" ? `manual:${viewerSettings.viewZoom}` : viewerSettings.zoomMode}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "fit" || v === "fit100") patchSettings({ zoomMode: v });
              else {
                const zoom = Number(v.split(":")[1]);
                patchSettings({ zoomMode: "manual", viewZoom: zoom });
              }
            }}
            style={{
              fontSize: 10,
              background: "#333",
              color: "#ccc",
              border: "1px solid #555",
              borderRadius: 3,
              width: 48,
              fontVariantNumeric: "tabular-nums",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title="表示倍率"
          >
            {ZOOM_PRESETS.map((p) => (
              <option
                key={p.label}
                value={p.mode === "manual" ? `manual:${p.zoom}` : p.mode}
              >
                {p.label}
              </option>
            ))}
            <option value={`manual:${effectiveZoom}`}>{zoomPercent}%</option>
          </select>

          <select
            value="full"
            onChange={(e) => {
              if (e.target.value === "full") patchSettings({ resolutionProxy: "full" });
            }}
            style={{
              fontSize: 10,
              background: "#333",
              color: "#ccc",
              border: "1px solid #555",
              borderRadius: 3,
              width: 44,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title="解像度プロキシ — Full のみ有効（Half/Quarter は将来実装予定）"
          >
            <option value="full">Full</option>
            <option value="half" disabled style={{ color: "#666" }}>Half (将来)</option>
            <option value="quarter" disabled style={{ color: "#666" }}>Quarter (将来)</option>
          </select>

          <OverlayToggles settings={viewerSettings} onChange={patchSettings} />
        </span>

        <CacheStatusBadge status={cacheStatus} autoCache={autoCacheSession} />

        <label
          style={{ fontSize: 10, color: effectiveCacheEnabled ? "#aaa" : "#666", display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}
          title="OFF: 常に live 描画（HTML/bundle 向け）。RAM/disk への書き込みなし"
        >
          <input
            type="checkbox"
            checked={effectiveCacheEnabled}
            onChange={(e) => patchCacheSettings({ enabled: e.target.checked })}
          />
          Caching
        </label>
        {effectiveCacheEnabled && (
          <>
            <button
              onClick={() => void previewCacheService.clearAll()}
              style={{ ...btnStyle, fontSize: 10 }}
              title="プレビューキャッシュを全削除"
            >
              Clear
            </button>
            <label style={{ fontSize: 10, color: "#888", display: "inline-flex", alignItems: "center", gap: 4 }}>
              RAM
              <input
                type="number"
                min={64}
                max={4096}
                value={cacheSettings.maxRamMB}
                onChange={(e) => {
                  const maxRamMB = Math.max(64, Math.min(4096, Number(e.target.value) || 256));
                  patchCacheSettings({ maxRamMB });
                }}
                style={{ width: 48, fontSize: 10, background: "#222", color: "#ccc", border: "1px solid #555" }}
              />
              MB
            </label>
          </>
        )}

        {comp && (
          <span style={{ fontSize: 10, color: "#666", marginLeft: "auto" }}>
            <span style={{ color: "#9bd", marginRight: 6 }}>{comp.name}</span>
            {comp.width}×{comp.height} @ {comp.fps}fps
          </span>
        )}
      </div>

      {/* §25.1 canvas area */}
      <div
        ref={fitRef}
        style={{
          flex: 1,
          position: "relative",
          overflow: "hidden",
          background: "#111",
          cursor: spaceHeld ? "grab" : "default",
        }}
        onMouseDown={beginSpacePan}
      >
        {comp ? (
          <div
            ref={stageHostRef}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: viewportSize.w || "100%",
              height: viewportSize.h || "100%",
              overflow: "hidden",
            }}
          >
            <div
              ref={stageRef}
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                width: comp.width,
                height: comp.height,
                flexShrink: 0,
                ...(comp.background
                  ? null
                  : viewerSettings.checkerboard
                    ? CHECKERBOARD_STYLE
                    : { background: "#000" }),
                boxShadow: "0 0 0 1px #444",
                transform: `scale(${effectiveZoom}) translate(${effectivePan.x}px, ${effectivePan.y}px)`,
                transformOrigin: "0 0",
                // 縮小表示(Fit/≤100%)では stage を合成レイヤー化し、ライブ CSS filter
                // (pixelStretch 等の displacement)を「ネイティブ解像度でラスタライズ→GPU 縮小」
                // させる。これをしないと Chrome は filter を scale 後のデバイス解像度で再評価し、
                // 変位マップのサンプリングが崩れて帯にスパイク(ガタガタ)が出る(export は 1:1 で無害)。
                // 毎フレーム焼き直しは発生せず性能不変・出力不変(非破壊)。>1 の拡大時は Chrome が
                // 拡大解像度で再ラスタライズするため無効なので付けない(不要な平坦化を避ける)。
                willChange: effectiveZoom <= 1 ? "transform" : undefined,
                overflow: "hidden",
              }}
            >
              <div
                ref={containerRef}
                data-testid="preview-canvas-root"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  visibility: useCachedFrame ? "hidden" : "visible",
                }}
              />
              <img
                ref={cacheOverlayRef}
                alt=""
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: "100%",
                  display: useCachedFrame ? "block" : "none",
                  pointerEvents: "none",
                }}
              />
              {project && (
                <PreviewViewerOverlay
                  comp={comp}
                  project={project}
                  frame={frame}
                  settings={viewerSettings}
                  viewZoom={effectiveZoom}
                  viewPan={effectivePan}
                  hostRect={hostRect}
                  selectedObject={primaryObject}
                  previewOverride={previewOverride}
                  draftTransform={draftTransform}
                  onDraftChange={setDraftTransform}
                  onCommit={handleCommitTransform}
                  onComponentPreview={handleComponentPreview}
                  onComponentCommit={handleComponentCommit}
                  boxGizmoEnabled={boxGizmoEnabled}
                  resolveCtx={{ expressions: evaluatorRef.current, previewCamera: previewCamera ?? undefined }}
                  onPan={handlePan}
                  textQuality={effectiveTextQuality}
                  getFont={(family, weight) => fontCacheRef.current.getFont(family, weight) ?? null}
                  getImageSize={(assetId) => imageCacheRef.current.getSize(assetId)}
                />
              )}
            </div>
          </div>
        ) : (
          <div style={{ color: "#555", fontSize: 13, padding: 20 }}>No composition — create a project first</div>
        )}
      </div>
    </div>
  );
}

function OverlayToggles({
  settings,
  onChange,
}: {
  settings: PreviewViewerSettings;
  onChange: (p: Partial<PreviewViewerSettings>) => void;
}) {
  const items: { key: keyof PreviewViewerSettings; label: string }[] = [
    { key: "checkerboard", label: "⬚" },
    { key: "safeMargins", label: "Safe" },
    { key: "grid", label: "Grid" },
    { key: "centerCross", label: "＋" },
    { key: "rulers", label: "Ruler" },
  ];
  return (
    <span style={{ display: "inline-flex", gap: 2 }}>
      {items.map((it) => (
        <button
          key={it.key}
          onClick={() => onChange({ [it.key]: !settings[it.key] })}
          style={{
            ...btnStyle,
            padding: "1px 5px",
            fontSize: 10,
            background: settings[it.key] ? "#2a3a4a" : "#333",
          }}
          title={String(it.key)}
        >
          {it.label}
        </button>
      ))}
    </span>
  );
}

const btnStyle: React.CSSProperties = {
  background: "#333",
  border: "1px solid #555",
  color: "#ccc",
  borderRadius: 3,
  padding: "2px 8px",
  cursor: "pointer",
  fontSize: 12,
};

function CacheStatusBadge({ status, autoCache }: { status: PreviewCacheDisplayStatus; autoCache?: boolean }) {
  if (status.kind === "off") {
    return <span style={{ fontSize: 10, color: "#666" }}>○ Cache OFF</span>;
  }
  if (autoCache) {
    return <span style={{ fontSize: 10, color: "#8af" }}>⚡ Auto Cache</span>;
  }
  if (status.kind === "realtime") {
    return <span style={{ fontSize: 10, color: "#6c6" }}>● Realtime</span>;
  }
  if (status.kind === "building") {
    return (
      <span style={{ fontSize: 10, color: "#cc6", display: "inline-block", minWidth: 96 }}>
        ◐ Caching <span style={{ fontVariantNumeric: "tabular-nums", display: "inline-block", minWidth: 24 }}>{Math.round(status.progress * 100)}%</span>
      </span>
    );
  }
  if (status.kind === "cached") {
    return <span style={{ fontSize: 10, color: "#6af" }}>▶ Cached</span>;
  }
  return null;
}
