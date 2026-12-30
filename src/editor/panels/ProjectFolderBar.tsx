import { useState } from "react";
import { createPortal } from "react-dom";
import type { DesktopFolder } from "../../desktop";
import { overwriteExternalProject } from "../externalChanges";
import { useEditorStore } from "../store";

// §20.4c 実フォルダーのプロジェクト（デスクトップ版のみ）。

export interface ProjectFolderActions {
  busy: string | null;
  error: string | null;
  /** プロジェクトの無いフォルダーを開こうとしたとき、何をするか選んでもらう。 */
  emptyFolder: DesktopFolder | null;
  open(): Promise<void>;
  saveTo(): Promise<void>;
  create(): Promise<void>;
  importZip(data: ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  resolveEmptyFolder(choice: "save" | "new" | "cancel"): Promise<void>;
}

export function useProjectFolderActions(): ProjectFolderActions {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [emptyFolder, setEmptyFolder] = useState<DesktopFolder | null>(null);
  const store = useEditorStore.getState;

  const run = async (label: string, task: () => Promise<void>): Promise<void> => {
    setError(null);
    setBusy(label);
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const pick = async (title: string): Promise<DesktopFolder | null> =>
    (await window.mafterDesktop?.projectFolders.pick(title)) ?? null;

  const save = (folder: DesktopFolder) =>
    store().saveProjectToFolder(folder, (done, total) => setBusy(`フォルダーへ保存中… (${done}/${total})`));

  return {
    busy,
    error,
    emptyFolder,
    open: () => run("フォルダーを開いています…", async () => {
      const folder = await pick("プロジェクトのフォルダーを開く");
      if (!folder) return;
      if (folder.hasProject) await store().openProjectFolder(folder);
      else setEmptyFolder(folder);
    }),
    saveTo: () => run("フォルダーへ保存中…", async () => {
      const folder = await pick("プロジェクトの保存先フォルダーを選ぶ");
      if (folder) await save(folder);
    }),
    create: () => run("新規プロジェクトを作成中…", async () => {
      const folder = await pick("新規プロジェクトのフォルダーを選ぶ");
      if (folder) await store().createProjectInFolder(folder);
    }),
    importZip: (data) => run("zip を展開中…", async () => {
      const folder = await pick("zip の展開先フォルダーを選ぶ");
      if (folder) await store().importZipToFolder(folder, data);
    }),
    close: () => run("アプリ内のプロジェクトを開いています…", () => store().closeProjectFolder()),
    resolveEmptyFolder: async (choice) => {
      const folder = emptyFolder;
      setEmptyFolder(null);
      if (!folder || choice === "cancel") return;
      await run("フォルダーへ保存中…", () => (choice === "save" ? save(folder) : store().createProjectInFolder(folder)));
    },
  };
}

export function ProjectFolderBar({ actions, disabled }: { actions: ProjectFolderActions; disabled: boolean }) {
  const folder = useEditorStore((s) => s.projectFolder);
  const external = useEditorStore((s) => s.externalChange);
  if (!window.mafterDesktop?.projectFolders) return null;
  const off = disabled || actions.busy !== null;

  return (
    <div style={{ marginTop: 4 }}>
      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
        <button onClick={() => void actions.open()} disabled={off} style={buttonStyle}>📂 フォルダーを開く…</button>
        <button onClick={() => void actions.saveTo()} disabled={off} style={buttonStyle}>
          {folder ? "別のフォルダーへ保存…" : "フォルダーへ保存…"}
        </button>
        {folder && (
          <button onClick={() => void actions.close()} disabled={off} style={buttonStyle} title="アプリ内に保存されているプロジェクトへ戻る（フォルダーの中身は残ります）">
            フォルダーを閉じる
          </button>
        )}
      </div>
      <div
        data-testid="project-location"
        title={folder?.path}
        style={{ marginTop: 3, fontSize: 10, color: "#888", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
      >
        保存場所: {folder?.path ?? "アプリ内"}
      </div>
      {folder && external?.kind === "applied" && (
        <div role="status" style={{ color: "#8da", fontSize: 10 }}>外部の変更を反映しました（Undo で戻せます）</div>
      )}
      {folder && external?.kind === "error" && (
        <div role="alert" style={{ color: "#f88", fontSize: 10, overflowWrap: "anywhere", userSelect: "text" }}>
          <div>外部で変更された project.json を読み込めません。直るまで、ここでの編集は保存されません。</div>
          <div style={{ whiteSpace: "pre-wrap", margin: "3px 0" }}>{external.message}</div>
          <button onClick={() => void overwriteExternalProject()} style={buttonStyle}>エディタの内容で上書き</button>
        </div>
      )}
      {actions.error && (
        <div role="alert" style={{ color: "#f88", fontSize: 10, overflowWrap: "anywhere" }}>{actions.error}</div>
      )}
      {actions.busy && <Overlay><div role="status">{actions.busy}</div></Overlay>}
      {actions.emptyFolder && !actions.busy && (
        <Overlay>
          <div role="dialog" aria-label="プロジェクトのないフォルダー" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ overflowWrap: "anywhere" }}>
              このフォルダーにはプロジェクトがありません。
              <br />
              <span style={{ color: "#999" }}>{actions.emptyFolder.path}</span>
            </div>
            <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button onClick={() => void actions.resolveEmptyFolder("save")} style={buttonStyle}>今のプロジェクトを保存</button>
              <button onClick={() => void actions.resolveEmptyFolder("new")} style={buttonStyle}>新規プロジェクトを作成</button>
              <button onClick={() => void actions.resolveEmptyFolder("cancel")} style={buttonStyle}>キャンセル</button>
            </div>
          </div>
        </Overlay>
      )}
    </div>
  );
}

/** 写している最中に編集や素材の追加をさせないため、画面全体を覆う。 */
function Overlay({ children }: { children: React.ReactNode }) {
  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: 10000, background: "#000a", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ background: "#222", border: "1px solid #444", borderRadius: 4, padding: 16, maxWidth: 440, color: "#ddd", fontSize: 12 }}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

const buttonStyle: React.CSSProperties = {
  background: "#2a2a2a",
  color: "#bbb",
  border: "1px solid #444",
  borderRadius: 3,
  padding: "2px 8px",
  fontSize: 11,
  cursor: "pointer",
};
