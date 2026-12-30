import { bytesToText, toBytes, type FileSystem } from "./FileSystem";
import { MEDIA_FILE_MIN_BYTES, OpfsMediaCache } from "./OpfsMediaCache";
import type { DesktopFolder, DesktopProjectFolders } from "../desktop";

// §11.1 main プロセスの NodeFs を IPC 越しに使う renderer 側の FS。
// id は main が発行したフォルダーの札。renderer は任意のパスを指定できない。
const CACHE_PREFIX = "folder-";

/** ディスクの project.json がアプリの外で変わっていたので、保存しなかった。 */
export class ExternalChangeError extends Error {
  constructor() {
    super("project.json がアプリの外で変更されています");
    this.name = "ExternalChangeError";
  }
}

export class DesktopFolderFs implements FileSystem {
  private readonly media: OpfsMediaCache;
  private pruned: Promise<void> | null = null;

  constructor(
    readonly folder: DesktopFolder,
    readonly api: DesktopProjectFolders,
  ) {
    this.media = new OpfsMediaCache(`${CACHE_PREFIX}${folder.cacheKey}`);
  }

  read(path: string): Promise<Uint8Array> {
    return this.api.read(this.folder.id, path);
  }

  /**
   * §11.1 再生用に素材を読む。IPC で受けた大きいバイト列を Blob にすると Chrome の上限にかかるので、
   * IndexedDbFs と同じく OPFS の写しを File で渡す。写しはフォルダー 1 つ分だけ残す。
   */
  async readMedia(path: string): Promise<File | Uint8Array | null> {
    const stat = await this.api.stat(this.folder.id, path);
    if (!stat) return null;
    if (stat.size < MEDIA_FILE_MIN_BYTES) return this.read(path);
    await (this.pruned ??= this.media.pruneNamespaces(CACHE_PREFIX));
    // アプリの外で差し替えられることがあるので、大きさと更新時刻が同じ写しだけを使う。
    const key = `${path}@${stat.size}-${stat.mtimeMs}`;
    return this.media.exclusive(path, async () => {
      const cached = await this.media.open(key);
      if (cached) return cached;
      await this.media.prune(`${path}@`, key);
      const bytes = await this.read(path);
      return (await this.media.store(key, bytes)) ?? bytes;
    });
  }

  async readText(path: string): Promise<string> {
    return bytesToText(await this.read(path));
  }

  async write(path: string, data: Uint8Array | string): Promise<void> {
    if (!(await this.api.write(this.folder.id, path, toBytes(data)))) throw new ExternalChangeError();
  }

  list(dir: string): Promise<string[]> {
    return this.api.list(this.folder.id, dir);
  }

  exists(path: string): Promise<boolean> {
    return this.api.exists(this.folder.id, path);
  }

  async delete(path: string): Promise<void> {
    await this.api.delete(this.folder.id, path);
    if (path.startsWith("assets/")) await this.media.prune(`${path}@`, null);
  }

  async mkdir(_path: string): Promise<void> {
    // ディレクトリは write が作る（INV-4）。
  }
}
