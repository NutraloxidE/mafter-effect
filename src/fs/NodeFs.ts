import { mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isProjectPath } from "../core/paths";
import { bytesToText, isUnder, normalizePath, toBytes, type FileSystem } from "./FileSystem";

// §11.1 NodeFs — 実フォルダーをプロジェクトとして読み書きする（Electron の main プロセス用）。
// Node 専用。ブラウザ bundle から import しない（renderer は DesktopFolderFs で IPC 越しに使う）。

const TMP_SUFFIX = ".mafter-tmp";
const RENAME_RETRY_MS = [20, 50, 100, 200, 400];

function errorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/** Windows ではウイルス対策や同期ソフトが対象を一瞬開いていて、rename が EPERM / EBUSY になる。 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (const wait of RENAME_RETRY_MS) {
    try {
      return await rename(from, to);
    } catch (e) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(errorCode(e) ?? "")) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return rename(from, to);
}

function isIgnoredName(name: string): boolean {
  return name.startsWith(".") || name.endsWith(TMP_SUFFIX) || name === "Thumbs.db" || name === "desktop.ini";
}

export class NodeFs implements FileSystem {
  readonly root: string;
  // 変更は発行順に 1 つずつ行う。自動保存は完了を待たずに次々呼ばれるため、並行に書くと
  // 古い project.json が後から勝つことがある。
  private tail: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async read(p: string): Promise<Uint8Array> {
    const key = this.key(p);
    await this.idle();
    try {
      return await readFile(await this.locate(key));
    } catch (e) {
      if (errorCode(e) === "ENOENT") throw new Error(`NodeFs: file not found: ${key}`);
      throw e;
    }
  }

  async readText(p: string): Promise<string> {
    return bytesToText(await this.read(p));
  }

  write(p: string, data: Uint8Array | string): Promise<void> {
    return this.enqueue(async () => {
      const target = await this.locate(this.key(p));
      await mkdir(path.dirname(target), { recursive: true });
      // 書いている途中で落ちても、元のファイルを壊さない。
      const tmp = `${target}.${process.pid}-${this.tmpSeq++}${TMP_SUFFIX}`;
      try {
        await writeFile(tmp, toBytes(data));
        await renameWithRetry(tmp, target);
      } catch (e) {
        await rm(tmp, { force: true }).catch(() => { /* 元のエラーを優先 */ });
        throw e;
      }
    });
  }

  async list(dir: string): Promise<string[]> {
    await this.idle();
    const prefix = normalizePath(dir);
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(path.join(this.root, ...rel.split("/")), { withFileTypes: true });
      } catch (e) {
        if (errorCode(e) === "ENOENT" && rel !== "") return;
        throw e;
      }
      for (const entry of entries) {
        if (isIgnoredName(entry.name)) continue;
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (isProjectPath(`${child}/x`) && (isUnder(prefix, child) || isUnder(child, prefix))) await walk(child);
        } else if (entry.isFile() && isProjectPath(child) && isUnder(prefix, child)) {
          out.push(child);
        }
      }
    };
    await walk("");
    return out.sort();
  }

  async exists(p: string): Promise<boolean> {
    return (await this.stat(p)) !== null;
  }

  /** ファイルの大きさと更新時刻。無ければ null。 */
  async stat(p: string): Promise<{ size: number; mtimeMs: number } | null> {
    const key = this.key(p);
    await this.idle();
    try {
      const s = await stat(await this.locate(key));
      return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null;
    } catch (e) {
      if (errorCode(e) === "ENOENT" || errorCode(e) === "ENOTDIR") {
        // フォルダー自体が消えた（USB を抜いた等）ときに「ファイルが無い」と答えると、
        // 呼び出し側が新規プロジェクトとして扱ってしまう。
        await stat(this.root);
        return null;
      }
      throw e;
    }
  }

  delete(p: string): Promise<void> {
    return this.enqueue(async () => {
      const key = this.key(p);
      await rm(await this.locate(key), { force: true });
      // 空になった親を片付ける（IndexedDbFs に空ディレクトリは無い・INV-4）。
      const parts = key.split("/").slice(0, -1);
      while (parts.length > 0) {
        try {
          await rmdir(path.join(this.root, ...parts));
        } catch {
          return;
        }
        parts.pop();
      }
    });
  }

  async mkdir(_path: string): Promise<void> {
    // ディレクトリは write が作る。空ディレクトリは表現しない（INV-4）。
  }

  /** 発行済みの書き込みがすべて終わるまで待つ（アプリ終了前など）。 */
  async idle(): Promise<void> {
    await this.tail.catch(() => { /* 失敗は書き込みを頼んだ側に届いている */ });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.catch(() => { /* 後続を止めない */ });
    return run;
  }

  private key(p: string): string {
    const key = normalizePath(p);
    const invalid = key.split("/").some((s) => s === "." || s === ".." || /[\0:]/.test(s));
    if (invalid || !isProjectPath(key)) throw new Error(`NodeFs: not a project path: ${p}`);
    return key;
  }

  /** key の実パス。途中のシンボリックリンクがフォルダーの外へ出るなら拒否する。 */
  private async locate(key: string): Promise<string> {
    const target = path.join(this.root, ...key.split("/"));
    const root = await realpath(this.root);
    let probe = target;
    for (;;) {
      try {
        const real = await realpath(probe);
        const rel = path.relative(root, real);
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw new Error(`NodeFs: path is outside the project folder: ${key}`);
        }
        return target;
      } catch (e) {
        if (errorCode(e) !== "ENOENT" || probe === this.root) throw e;
        probe = path.dirname(probe);
      }
    }
  }
}
