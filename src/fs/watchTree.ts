import { statSync, readdirSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

export interface TreeWatcher {
  close(): void;
}

/**
 * root 以下の変更を、root からの相対パスで知らせる（名前が分からないときは null）。
 * accept が false を返したディレクトリ（.git など）の中は見ない（Linux のみ。ほかは通知を受けた側で捨てる）。
 */
export function watchTree(
  root: string,
  accept: (dir: string) => boolean,
  onEvent: (relative: string | null) => void,
  onError: () => void,
): TreeWatcher {
  if (process.platform !== "linux") {
    const watcher = watch(root, { recursive: true }, (_event, name) => onEvent(name));
    watcher.on("error", onError);
    return watcher;
  }
  // Linux の recursive は、rename で差し替えられたファイルの以後の変更を知らせない
  // （ファイル自体を見張っているため。Node 22 で確認）。ディレクトリを 1 つずつ見張る。
  const dirs = new Map<string, FSWatcher>();
  const add = (dir: string): void => {
    if (dirs.has(dir)) return;
    const watcher = watch(path.join(root, dir), (_event, name) => {
      if (name === null) return onEvent(null);
      const child = path.join(dir, name);
      onEvent(child);
      if (accept(child) && statSync(path.join(root, child), { throwIfNoEntry: false })?.isDirectory()) scan(child, true);
    });
    const drop = (): void => {
      dirs.delete(dir);
      watcher.close();
      if (dir === "") onError();
    };
    watcher.on("error", drop);
    dirs.set(dir, watcher);
  };
  const scan = (dir: string, report: boolean): void => {
    // 消えて作り直されたディレクトリでは、前の見張りは働かない。
    if (report) {
      dirs.get(dir)?.close();
      dirs.delete(dir);
    }
    try {
      add(dir);
      for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (accept(child)) scan(child, report);
        } else if (report) onEvent(child);
      }
    } catch (e) {
      if (dir === "") throw e;
    }
  };
  scan("", false);
  return { close: () => { for (const watcher of dirs.values()) watcher.close(); } };
}
