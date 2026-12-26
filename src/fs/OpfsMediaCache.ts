// §11.1 大きいメディアの再生用キャッシュ（OPFS）。
//
// IndexedDB のバイト列を Blob にすると、Chrome の Blob 容量の上限に数えられる。数百 MB の動画では、
// 空きメモリやディスクしだいで拒否され（net::ERR_BLOB_OUT_OF_MEMORY）、<video> が読めなくなる。
// OPFS の File はディスク上のファイルを指すだけなので、この上限にかからず、全体をメモリへ載せる必要もない。
//
// 正本は IndexedDB のまま。ここは捨ててよい写しで、FS の list / zip には現れない（INV-4）。

const ROOT_DIR = "media-cache";
const WRITE_CHUNK = 8 * 1024 * 1024;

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

async function sameBytes(file: File, data: Uint8Array): Promise<boolean> {
  if (file.size !== data.byteLength) return false;
  for (let at = 0; at < data.byteLength; at += WRITE_CHUNK) {
    const chunk = new Uint8Array(await file.slice(at, at + WRITE_CHUNK).arrayBuffer());
    for (let i = 0; i < chunk.length; i++) if (chunk[i] !== data[at + i]) return false;
  }
  return true;
}
