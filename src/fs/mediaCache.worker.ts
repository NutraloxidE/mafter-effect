// §11.1 IndexedDB の素材を OPFS へ写す Worker。
// 数百 MB の読み出しと書き込みをメインスレッドで行うと、再生中は描画と取り合って写しが進まず、
// 終わるまで動画が出ない。バイト列もメインスレッドへは渡さない。

export interface MediaCacheRequest {
  id: number;
  dbName: string;
  storeName: string;
  key: string;
  /** OPFS のルートからのディレクトリ。 */
  dirs: string[];
  fileName: string;
  minBytes: number;
}

/** stored = 写しができた。bytes = 小さい・空きが無いなどで写さなかった素材そのもの。どちらも無ければ素材が無い。 */
export interface MediaCacheResponse {
  id: number;
  stored?: boolean;
  bytes?: Uint8Array<ArrayBuffer>;
  error?: string;
}

// tsconfig は DOM lib なので、Worker 専用の API は使うぶんだけ型を書く。
interface SyncAccessHandle {
  write(data: Uint8Array<ArrayBuffer>, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}
type WorkerFileHandle = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncAccessHandle>;
  move?: (name: string) => Promise<void>;
};

const WRITE_CHUNK = 8 * 1024 * 1024;

function readBytes(req: MediaCacheRequest): Promise<Uint8Array<ArrayBuffer> | undefined> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(req.dbName);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const get = db.transaction(req.storeName, "readonly").objectStore(req.storeName).get(req.key);
      get.onsuccess = () => { db.close(); resolve(get.result as Uint8Array<ArrayBuffer> | undefined); };
      get.onerror = () => { db.close(); reject(get.error); };
    };
  });
}

async function store(req: MediaCacheRequest, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const { quota, usage } = await navigator.storage.estimate();
  // 書き込みで容量を使い切ると、正本（IndexedDB）の自動保存まで失敗する。
  if (quota !== undefined && usage !== undefined && quota - usage < bytes.byteLength * 2) return false;
  let dir = await navigator.storage.getDirectory();
  for (const name of req.dirs) dir = await dir.getDirectoryHandle(name, { create: true });
  // 書きかけを本物と間違えないよう、別名で書き終えてから名前を変える。
  const partName = `${req.fileName}.part`;
  const part: WorkerFileHandle = await dir.getFileHandle(partName, { create: true });
  try {
    if (!part.createSyncAccessHandle || !part.move) return false;
    const out = await part.createSyncAccessHandle();
    try {
      out.truncate(0);
      for (let at = 0; at < bytes.byteLength;) {
        const written = out.write(bytes.subarray(at, at + WRITE_CHUNK), { at });
        if (written <= 0) throw new Error("OPFS write failed");
        at += written;
      }
      out.flush();
    } finally {
      out.close();
    }
    await part.move(req.fileName);
    return true;
  } finally {
    await dir.removeEntry(partName).catch(() => { /* 名前を変え終えている */ });
  }
}

self.onmessage = async (ev: MessageEvent<MediaCacheRequest>) => {
  const req = ev.data;
  const reply = (res: Omit<MediaCacheResponse, "id">, transfer: Transferable[] = []) =>
    (self as unknown as Worker).postMessage({ id: req.id, ...res }, transfer);
  try {
    const bytes = await readBytes(req);
    if (!bytes) return reply({});
    if (bytes.byteLength >= req.minBytes && await store(req, bytes).catch(() => false)) return reply({ stored: true });
    reply({ bytes }, [bytes.buffer]);
  } catch (e) {
    reply({ error: e instanceof Error ? e.message : String(e) });
  }
};
