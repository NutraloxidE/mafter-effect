import { parseExternalProject } from "../core/checkExternalProject";
import { PROJECT_JSON } from "../core/paths";
import { saveProject } from "../core/projectFs";
import { serializeProject } from "../core/serialize";
import { DesktopFolderFs, ExternalChangeError } from "../fs/DesktopFolderFs";
import { globalWaveformCache } from "../fs/WaveformCacheDb";
import { registerAssetFonts } from "../runtime/assetFontFaces";
import { evictPreviewMediaAsset } from "../runtime/imageAssetCache";
import { evictVideoPrimed } from "../runtime/videoWarmupCache";
import { evictAudioBuffer } from "./audioBufferCache";
import { pushCommand } from "./commands";
import { previewCacheService } from "./previewCacheService";
import { projectFs } from "./projectFs";
import { useEditorStore } from "./store";

// §20.4c 開いている実フォルダーを、AI など外のツールが書き換えたときの取り込み（デスクトップ版のみ）。

export type ExternalChange =
  | { kind: "applied" }
  /** 取り込めない内容。直るか、overwriteExternalProject を呼ぶまで、エディタは保存できない。 */
  | { kind: "error"; message: string };

/** 書きかけを読んだだけかもしれないので、知らせる前に一度読み直す。 */
const RETRY_MS = 700;

function currentFolderFs(): DesktopFolderFs | null {
  const { current } = projectFs;
  return current instanceof DesktopFolderFs ? current : null;
}

let running: Promise<void> | null = null;
let again = false;

/** ディスクの project.json がエディタの知らない内容なら取り込む。重ねて呼ばれたら、最後にもう一度確かめる。 */
export function syncExternalProject(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      try {
        await syncOnce(true);
      } catch (e) {
        console.error("external project sync failed", e);
      }
    } while (again);
  })().finally(() => { running = null; });
  return running;
}

async function syncOnce(retry: boolean): Promise<void> {
  const folderFs = currentFolderFs();
  if (!folderFs) return;
  const { api, folder } = folderFs;
  const external = await api.externalProject(folder.id);
  if (currentFolderFs() !== folderFs) return;
  if (!external) {
    // 壊れた内容が、エディタの知っている内容へ戻された。止まっていた編集を保存する。
    if (useEditorStore.getState().externalChange?.kind === "error") {
      const { project } = useEditorStore.getState();
      useEditorStore.setState({ externalChange: null });
      if (project) {
        await saveProject(projectFs, project).catch((e) => {
          if (!(e instanceof ExternalChangeError)) throw e;
          again = true;
        });
      }
    }
    return;
  }

  let parsed;
  try {
    parsed = parseExternalProject(external.data);
  } catch (e) {
    if (retry) {
      await new Promise((r) => setTimeout(r, RETRY_MS));
      return syncOnce(false);
    }
    useEditorStore.setState({ externalChange: { kind: "error", message: e instanceof Error ? e.message : String(e) } });
    return;
  }

  // ここから await を挟まない。間に編集が入ると、その自動保存が取り込みと前後する。
  const { project: after, missingBlendModes } = parsed;
  const before = useEditorStore.getState().project;
  void api.adoptProject(folder.id, external.version);
  if (before && serializeProject(before) === serializeProject(after)) {
    useEditorStore.setState({ externalChange: null });
    return;
  }
  useEditorStore.setState((s) => {
    const comp = after.compositions.find((c) => c.id === s.currentCompId)
      ?? after.compositions.find((c) => c.id === after.rootComposition)!;
    const layerIds = new Set(comp.kind === "timeline" ? comp.objects.map((o) => o.id) : []);
    return {
      project: after,
      currentCompId: comp.id,
      currentFrame: Math.min(s.currentFrame, Math.max(0, comp.duration - 1)),
      selectedObjectIds: s.selectedObjectIds.filter((id) => layerIds.has(id)),
      selectedKfKeys: [],
      // 1 つの編集として履歴に積む。ぶつかったエディタ側の編集も Undo で取り戻せる。
      undoStack: before ? pushCommand(s.undoStack, { label: "外部の変更", before, after }) : s.undoStack,
      projectRevision: s.projectRevision + 1,
      previewOverride: null,
      missingBlendModes,
      externalChange: { kind: "applied" },
    };
  });
  void registerAssetFonts(after, projectFs);
  if (JSON.stringify(before?.pluginRefs) !== JSON.stringify(after.pluginRefs)) {
    await useEditorStore.getState().loadPlugins();
  }
  await useEditorStore.getState().rehydrateAnimatedRasters();
}

/** 取り込めない外部の内容を捨てて、エディタの内容で保存する。 */
export async function overwriteExternalProject(): Promise<void> {
  const folderFs = currentFolderFs();
  if (!folderFs) return;
  const external = await folderFs.api.externalProject(folderFs.folder.id);
  if (external) await folderFs.api.adoptProject(folderFs.folder.id, external.version);
  useEditorStore.setState({ externalChange: null });
  await useEditorStore.getState().saveToFs();
}

/** project.json 以外（素材・脚本・HTML コンプ・plugin）の変更を、キャッシュを捨てて画面に出す。 */
async function reloadFiles(paths: string[]): Promise<void> {
  const under = (dir: string): boolean => paths.some((p) => p.startsWith(`${dir}/`));
  if (under("scripts") || under("presets") || under("compositions")) projectFs.notifyReloaded();
  const project = useEditorStore.getState().project;
  if (under("assets") && project) {
    const changed = new Set(paths);
    for (const asset of project.assets) {
      const files = [asset.path, asset.meta?.originalPath, asset.meta?.alphaPath];
      if (!files.some((f) => typeof f === "string" && changed.has(f))) continue;
      evictPreviewMediaAsset(asset.id);
      evictVideoPrimed(asset.id);
      evictAudioBuffer(asset.id);
      globalWaveformCache.evict(asset.id);
    }
    void registerAssetFonts(project, projectFs);
  }
  // 焼いたフレームのキーはファイルの中身を含まない。
  await previewCacheService.clearAll();
  if (under("plugins")) await useEditorStore.getState().loadPlugins();
  // 読み込みと描画は project の差し替えで走る。内容は同じなので、履歴にも保存にも載せない。
  useEditorStore.setState((s) => ({
    project: s.project && { ...s.project },
    projectRevision: s.projectRevision + 1,
  }));
}

let listening = false;

/** 開いている実フォルダーの監視を始める。アプリ内保存なら止める。 */
export async function watchProjectFolder(): Promise<void> {
  const api = window.mafterDesktop?.projectFolders;
  if (!api) return;
  if (!listening) {
    listening = true;
    api.onChanged((id, paths) => {
      if (currentFolderFs()?.folder.id !== id) return;
      const files = paths.filter((p) => p !== PROJECT_JSON);
      void (async () => {
        if (files.length > 0) await reloadFiles(files);
        if (files.length < paths.length) await syncExternalProject();
      })();
    });
    // 通知の届かない場所（ネットワークドライブなど）でも、戻ってきたときには確かめる。
    window.addEventListener("focus", () => {
      if (!currentFolderFs()) return;
      void watchProjectFolder();
      void syncExternalProject();
    });
  }
  try {
    await api.watch(currentFolderFs()?.folder.id ?? null);
  } catch (e) {
    console.error("project folder: failed to watch", e);
  }
}
