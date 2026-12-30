import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { app, dialog, ipcMain, type BrowserWindow } from "electron";
import { PROJECT_JSON } from "../src/core/paths";
import { NodeFs } from "../src/fs/NodeFs";
import type { DesktopFolder } from "../src/desktop";

// 実フォルダーのプロジェクト（spec §11.1 NodeFs）。renderer には札（id）だけを渡し、
// 触れる場所は「ユーザーが選んだフォルダー」と「前回開いていたフォルダー」に限る。

const folders = new Map<string, NodeFs>();

function settingsPath(): string {
  return path.join(app.getPath("userData"), "project-folder.json");
}

async function open(folderPath: string): Promise<DesktopFolder> {
  const root = path.resolve(folderPath);
  // 同じフォルダーは同じ NodeFs を使う。別々に持つと書き込みの順番が保証されない。
  let entry = [...folders].find(([, fs]) => fs.root === root);
  if (!entry) {
    entry = [randomUUID(), new NodeFs(root)];
    folders.set(...entry);
  }
  const [id, fs] = entry;
  return {
    id,
    path: root,
    name: path.basename(root) || root,
    hasProject: await fs.exists(PROJECT_JSON),
    cacheKey: createHash("sha256").update(root).digest("hex").slice(0, 32),
  };
}

function folderFs(id: string): NodeFs {
  const fs = folders.get(id);
  if (!fs) throw new Error("project folder is not open");
  return fs;
}

async function readLastPath(): Promise<string | null> {
  try {
    const last = (JSON.parse(await readFile(settingsPath(), "utf8")) as { last?: unknown }).last;
    return typeof last === "string" ? last : null;
  } catch {
    return null;
  }
}

export function registerProjectFolders(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle("folder:pick", async (_e, title: string) => {
    const options: Electron.OpenDialogOptions = { title, message: title, properties: ["openDirectory", "createDirectory"] };
    const window = getWindow();
    const result = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
    const picked = result.filePaths[0];
    return result.canceled || !picked ? null : open(picked);
  });

  ipcMain.handle("folder:last", async () => {
    const last = await readLastPath();
    if (!last) return null;
    const found = await stat(last).then((s) => s.isDirectory(), () => false);
    return found ? open(last) : { missing: last };
  });

  ipcMain.handle("folder:remember", async (_e, id: string | null) => {
    const last = id === null ? null : folderFs(id).root;
    await mkdir(path.dirname(settingsPath()), { recursive: true });
    await writeFile(settingsPath(), JSON.stringify({ last }));
  });

  ipcMain.handle("folder:read", (_e, id: string, p: string) => folderFs(id).read(p));
  ipcMain.handle("folder:write", async (_e, id: string, p: string, data: Uint8Array) => {
    if (p === PROJECT_JSON) return folderFs(id).saveProject(data);
    await folderFs(id).write(p, data);
    return true;
  });
  ipcMain.handle("folder:externalProject", (_e, id: string) => folderFs(id).externalProject());
  ipcMain.handle("folder:adoptProject", (_e, id: string, version: string) => folderFs(id).adoptProject(version));

  let watched: { id: string; stop: () => void } | null = null;
  ipcMain.handle("folder:watch", (_e, id: string | null) => {
    if (watched?.id === id) return;
    watched?.stop();
    watched = null;
    if (id === null) return;
    const stop = folderFs(id).watch(
      (paths) => getWindow()?.webContents.send("folder:changed", id, paths),
      // 外付けドライブが外れたなど。次に watch を頼まれたときに始め直す。
      () => { if (watched?.id === id) watched = null; },
    );
    watched = { id, stop };
  });
  ipcMain.handle("folder:list", (_e, id: string, dir: string) => folderFs(id).list(dir));
  ipcMain.handle("folder:exists", (_e, id: string, p: string) => folderFs(id).exists(p));
  ipcMain.handle("folder:stat", (_e, id: string, p: string) => folderFs(id).stat(p));
  ipcMain.handle("folder:delete", (_e, id: string, p: string) => folderFs(id).delete(p));

  // 自動保存は完了を待たずに走るので、書き終える前にプロセスを落とさない。
  let drained = false;
  app.on("will-quit", (event) => {
    if (drained || folders.size === 0) return;
    event.preventDefault();
    void Promise.all([...folders.values()].map((fs) => fs.idle())).then(() => {
      drained = true;
      // will-quit の処理中に呼んだ quit は無視され、画面の無いプロセスが残る。
      setImmediate(() => app.quit());
    });
  });
}
