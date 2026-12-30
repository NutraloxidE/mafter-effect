import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isProjectPath, PROJECT_JSON } from "../core/paths";
import { watchTree, type TreeWatcher } from "./watchTree";
import { bytesToText, isUnder, normalizePath, toBytes, type FileSystem } from "./FileSystem";

// §11.1 NodeFs — 実フォルダーをプロジェクトとして読み書きする（Electron の main プロセス用）。
// Node 専用。ブラウザ bundle から import しない（renderer は DesktopFolderFs で IPC 越しに使う）。

const TMP_SUFFIX = ".mafter-tmp";
/** 1 回の保存でも通知は何度も来る。書き終わりを待ってまとめる。 */
const WATCH_SETTLE_MS = 150;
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

export interface FileStat {
  size: number;
  mtimeMs: number;
}

/** 外部ツールが書いた project.json。version は中身から決まる。 */
export interface ProjectFileSnapshot {
  data: Uint8Array;
  version: string;
}

function sameStat(a: FileStat | null, b: FileStat | null): boolean {
  return a === b || (!!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs);
}

function versionOf(data: Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

export class NodeFs implements FileSystem {
  readonly root: string;
  // 変更は発行順に 1 つずつ行う。自動保存は完了を待たずに次々呼ばれるため、並行に書くと
  // 古い project.json が後から勝つことがある。
  private tail: Promise<unknown> = Promise.resolve();
  private tmpSeq = 0;
  /** エディタが内容を知っている project.json。ディスクがこれと違えば、外部で変更されている。 */
  private known: { version: string; stat: FileStat | null } | null = null;
  /** 自分が最後に書いた（null = 消した）状態。監視の通知から自分の分を除く。 */
  private readonly own = new Map<string, FileStat | null>();
  private watcher: TreeWatcher | null = null;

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
    return this.enqueue(() => this.writeNow(this.key(p), toBytes(data)));
  }

  /**
   * エディタの project.json を保存する。エディタの知らない変更がディスクにあれば、
   * 上書きせずに false を返す（§11.1 外部の変更）。
   */
  saveProject(data: Uint8Array): Promise<boolean> {
    return this.enqueue(async () => {
      const stat = await this.statNow(PROJECT_JSON);
      if (stat && !(this.known && sameStat(this.known.stat, stat))) {
        const current = versionOf(await readFile(await this.locate(PROJECT_JSON)));
        if (current !== this.known?.version) return false;
      }
      await this.writeNow(PROJECT_JSON, data);
      this.known = { version: versionOf(data), stat: this.own.get(PROJECT_JSON) ?? null };
      return true;
    });
  }

  /** エディタの知らない project.json があれば返す。同じ内容、またはファイルが無ければ null。 */
  async externalProject(): Promise<ProjectFileSnapshot | null> {
    const stat = await this.stat(PROJECT_JSON);
    if (!stat || (this.known && sameStat(this.known.stat, stat))) return null;
    const data = await this.read(PROJECT_JSON);
    const version = versionOf(data);
    if (version !== this.known?.version) return { data, version };
    this.known.stat = stat;
    return null;
  }

  /** version の内容をエディタが取り込んだ。以後はその上に保存してよい。 */
  adoptProject(version: string): Promise<void> {
    return this.enqueue(async () => {
      this.known = { version, stat: null };
    });
  }

  /** アプリの外での変更を知らせる。返り値で止める。 */
  watch(onChange: (paths: string[]) => void, onLost: () => void): () => void {
    this.watcher?.close();
    const pending = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = async (): Promise<void> => {
      timer = null;
      const paths = [...pending];
      pending.clear();
      const changed: string[] = [];
      for (const p of paths) {
        try {
          if (!this.own.has(p) || !sameStat(this.own.get(p)!, await this.stat(p))) changed.push(p);
        } catch {
          /* フォルダーごと消えた・外を指すリンクなど。読む側でも読めない */
        }
      }
      if (changed.length > 0 && this.watcher === watcher) onChange(changed);
    };
    const isWatched = (p: string): boolean => isProjectPath(p) && !p.split("/").some(isIgnoredName);
    const onEvent = (filename: string | null): void => {
      // 通知が多すぎると名前が落ちる。そのときも project.json だけは確かめる。
      const p = filename === null ? PROJECT_JSON : normalizePath(filename);
      if (!isWatched(p)) return;
      pending.add(p);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void flush(), WATCH_SETTLE_MS);
    };
    const stop = (): void => {
      if (timer) clearTimeout(timer);
      watcher.close();
      if (this.watcher === watcher) this.watcher = null;
    };
    const watcher = watchTree(this.root, (dir) => isWatched(`${normalizePath(dir)}/x`), onEvent, () => {
      stop();
      onLost();
    });
    this.watcher = watcher;
    return stop;
  }

  private async writeNow(key: string, data: Uint8Array): Promise<void> {
    const target = await this.locate(key);
    await mkdir(path.dirname(target), { recursive: true });
    // 書いている途中で落ちても、元のファイルを壊さない。
    const tmp = `${target}.${process.pid}-${this.tmpSeq++}${TMP_SUFFIX}`;
    try {
      await writeFile(tmp, data);
      // rename は更新時刻を変えない。先に測れば、直後に外部が書いても自分の書き込みと取り違えない。
      const { size, mtimeMs } = await stat(tmp);
      await renameWithRetry(tmp, target);
      this.own.set(key, { size, mtimeMs });
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => { /* 元のエラーを優先 */ });
      throw e;
    }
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
  async stat(p: string): Promise<FileStat | null> {
    const key = this.key(p);
    await this.idle();
    return this.statNow(key);
  }

  private async statNow(key: string): Promise<FileStat | null> {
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
      this.own.set(key, null);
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
