// §11.1 大きいメディアの再生用キャッシュ（OPFS）。
//
// IndexedDB のバイト列を Blob にすると、Chrome の Blob 容量の上限に数えられる。数百 MB の動画では、
// 空きメモリやディスクしだいで拒否され（net::ERR_BLOB_OUT_OF_MEMORY）、<video> が読めなくなる。
// OPFS の File はディスク上のファイルを指すだけなので、この上限にかからず、全体をメモリへ載せる必要もない。
//
// 正本は IndexedDB のまま。ここは捨ててよい写しで、FS の list / zip には現れない（INV-4）。

import type { MediaCacheRequest, MediaCacheResponse } from "./mediaCache.worker";

/** これ以上の素材は OPFS の File で渡す（§11.1）。小さい物は写しを作る手間とディスクのほうが高い。 */
export const MEDIA_FILE_MIN_BYTES = 32 * 1024 * 1024;

const ROOT_DIR = "media-cache";
const WRITE_CHUNK = 8 * 1024 * 1024;

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, (res: MediaCacheResponse) => void>();

function ensureWorker(): Worker | null {
  if (worker || typeof Worker === "undefined") return worker;
  try {
    worker = new Worker(new URL("./mediaCache.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  worker.onmessage = (ev: MessageEvent<MediaCacheResponse>) => {
    pending.get(ev.data.id)?.(ev.data);
    pending.delete(ev.data.id);
  };
  worker.onerror = (e) => {
    for (const [id, resolve] of pending) resolve({ id, error: e.message || "media cache worker failed" });
    pending.clear();
    worker?.terminate();
    worker = null;
  };
  return worker;
}

export class OpfsMediaCache {
  constructor(private readonly namespace: string) {}

  /** 写しがあれば File を返す。読めなければ null。 */
  async open(key: string): Promise<File | null> {
    try {
      const dir = await this.dir(false);
      const file = dir && await (await dir.getFileHandle(encodeURIComponent(key))).getFile();
      return file && file.size > 0 ? file : null;
    } catch {
      return null;
    }
  }

  /**
   * 正本を Worker で読み、大きければ写して File を返す。小さい・空きが無いなどで写さなければバイト列、
   * 素材が無ければ null。Worker が使えなければ undefined（呼び出し側がメインスレッドで行う）。
   */
  async load(source: { dbName: string; storeName: string; key: string; minBytes: number }): Promise<File | Uint8Array | null | undefined> {
    const w = ensureWorker();
    if (!w) return undefined;
    const id = nextId++;
    const res = await new Promise<MediaCacheResponse>((resolve) => {
      pending.set(id, resolve);
      const req: MediaCacheRequest = {
        ...source, id, dirs: [ROOT_DIR, encodeURIComponent(this.namespace)], fileName: encodeURIComponent(source.key),
      };
      w.postMessage(req);
    });
    if (res.error !== undefined) return undefined;
    if (res.stored) return (await this.open(source.key)) ?? undefined;
    return res.bytes ?? null;
  }

  /** 写しを作って File を返す。OPFS が無い・空きが足りないなどで作れなければ null。 */
  async store(key: string, data: Uint8Array): Promise<File | null> {
    try {
      const { quota, usage } = await navigator.storage.estimate();
      // 書き込みで容量を使い切ると、正本（IndexedDB）の自動保存まで失敗する。
      if (quota !== undefined && usage !== undefined && quota - usage < data.byteLength * 2) return null;
      const dir = await this.dir(true);
      if (!dir) return null;
      const name = encodeURIComponent(key);
      const handle = await dir.getFileHandle(name, { create: true });
      // createWritable は close した時に初めて差し替わるので、書きかけの写しは残らない。
      const out = await handle.createWritable();
      try {
        for (let at = 0; at < data.byteLength; at += WRITE_CHUNK) {
          await out.write(data.subarray(at, at + WRITE_CHUNK) as Uint8Array<ArrayBuffer>);
        }
        await out.close();
      } catch (e) {
        await out.abort().catch(() => { /* 既に閉じている */ });
        await dir.removeEntry(name).catch(() => { /* 作れていない */ });
        throw e;
      }
      const file = await handle.getFile();
      return file.size === data.byteLength ? file : null;
    } catch {
      return null;
    }
  }

  /** 正本が書き換わる前に呼ぶ。同じ中身なら残す（消すと、再生中の <video> が読めなくなる）。 */
  async invalidate(key: string, next: Uint8Array | null): Promise<void> {
    const file = await this.open(key);
    if (!file || (next && await sameBytes(file, next))) return;
    const dir = await this.dir(false);
    // 消せないまま進むと、古い絵を出し続ける。書き込み側を失敗させる。
    await dir?.removeEntry(encodeURIComponent(key));
  }

  /** この名前空間のうち、prefix で始まる写しを keep 以外すべて捨てる。 */
  async prune(prefix: string, keep: string | null): Promise<void> {
    try {
      const dir = await this.dir(false);
      if (dir) await removeEntries(dir, (name) => name.startsWith(encodeURIComponent(prefix)) && name !== (keep && encodeURIComponent(keep)));
    } catch {
      /* 写しが無い */
    }
  }

  /** prefix で始まる名前空間のうち、自分以外を丸ごと捨てる。 */
  async pruneNamespaces(prefix: string): Promise<void> {
    try {
      const cache = await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT_DIR);
      await removeEntries(cache, (name) => name.startsWith(encodeURIComponent(prefix)) && name !== encodeURIComponent(this.namespace));
    } catch {
      /* 写しが無い */
    }
  }

  /** 写しの作成と破棄が、別のタブや別インスタンスと重ならないようにする。 */
  async exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    if (typeof navigator === "undefined" || !navigator.locks) return task();
    return navigator.locks.request(`${ROOT_DIR}:${this.namespace}/${key}`, task);
  }

  private async dir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
    if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return null;
    const root = await navigator.storage.getDirectory();
    const cache = await root.getDirectoryHandle(ROOT_DIR, { create });
    return cache.getDirectoryHandle(encodeURIComponent(this.namespace), { create });
  }
}

async function removeEntries(dir: FileSystemDirectoryHandle, match: (name: string) => boolean): Promise<void> {
  const names: string[] = [];
  // TS 5.6 の DOM 型に keys() が無い。
  for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) if (match(name)) names.push(name);
  for (const name of names) await dir.removeEntry(name, { recursive: true }).catch(() => { /* 使用中。次の機会に消える */ });
}

async function sameBytes(file: File, data: Uint8Array): Promise<boolean> {
  if (file.size !== data.byteLength) return false;
  for (let at = 0; at < data.byteLength; at += WRITE_CHUNK) {
    const chunk = new Uint8Array(await file.slice(at, at + WRITE_CHUNK).arrayBuffer());
    for (let i = 0; i < chunk.length; i++) if (chunk[i] !== data[at + i]) return false;
  }
  return true;
}
