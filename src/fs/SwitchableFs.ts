import type { FileSystem } from "./FileSystem";

/** FileSystem に含めない、実装ごとの任意メソッド（§11.1）。 */
export interface FsExtras {
  readBatch?(paths: string[]): Promise<Map<string, Uint8Array>>;
  /** 再生用に素材を読む。大きい物はディスク上の File、無ければ null。 */
  readMedia?(path: string): Promise<File | Uint8Array | null>;
}

/**
 * エディタ全体が 1 つだけ持つ FS。中身（IndexedDbFs / 実フォルダー）だけを差し替えるので、
 * 参照を持ち続けている側（preview・module loader・plugin）は切り替えを意識しない。
 */
export class SwitchableFs implements FileSystem {
  private readonly reloadListeners = new Set<() => void>();

  constructor(private backend: FileSystem & FsExtras) {}

  /** いまの中身。途中で切り替わると困る複数手順の処理は、最初にこれを取っておく。 */
  get current(): FileSystem {
    return this.backend;
  }

  use(backend: FileSystem & FsExtras): void {
    this.backend = backend;
  }

  /** 同じパスの中身が入れ替わった（切り替え・再読み込み）ことを、パスでキャッシュする側へ伝える。 */
  notifyReloaded(): void {
    for (const listener of this.reloadListeners) listener();
  }

  onReloaded(listener: () => void): () => void {
    this.reloadListeners.add(listener);
    return () => this.reloadListeners.delete(listener);
  }

  read(path: string): Promise<Uint8Array> { return this.backend.read(path); }
  readText(path: string): Promise<string> { return this.backend.readText(path); }
  write(path: string, data: Uint8Array | string): Promise<void> { return this.backend.write(path, data); }
  list(dir: string): Promise<string[]> { return this.backend.list(dir); }
  exists(path: string): Promise<boolean> { return this.backend.exists(path); }
  delete(path: string): Promise<void> { return this.backend.delete(path); }
  mkdir(path: string): Promise<void> { return this.backend.mkdir(path); }

  async readMedia(path: string): Promise<File | Uint8Array | null> {
    const { backend } = this;
    if (backend.readMedia) return backend.readMedia(path);
    return (await backend.exists(path)) ? backend.read(path) : null;
  }

  async readBatch(paths: string[]): Promise<Map<string, Uint8Array>> {
    const { backend } = this;
    if (backend.readBatch) return backend.readBatch(paths);
    const out = new Map<string, Uint8Array>();
    await Promise.all(paths.map(async (path) => {
      if (await backend.exists(path)) out.set(path, await backend.read(path));
    }));
    return out;
  }
}
