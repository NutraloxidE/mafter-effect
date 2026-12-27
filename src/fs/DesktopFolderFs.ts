import { bytesToText, toBytes, type FileSystem } from "./FileSystem";
import type { DesktopFolder, DesktopProjectFolders } from "../desktop";

// §11.1 main プロセスの NodeFs を IPC 越しに使う renderer 側の FS。
// id は main が発行したフォルダーの札。renderer は任意のパスを指定できない。
export class DesktopFolderFs implements FileSystem {
  constructor(
    readonly folder: DesktopFolder,
    private readonly api: DesktopProjectFolders,
  ) {}

  read(path: string): Promise<Uint8Array> {
    return this.api.read(this.folder.id, path);
  }

  async readText(path: string): Promise<string> {
    return bytesToText(await this.read(path));
  }

  write(path: string, data: Uint8Array | string): Promise<void> {
    return this.api.write(this.folder.id, path, toBytes(data));
  }

  list(dir: string): Promise<string[]> {
    return this.api.list(this.folder.id, dir);
  }

  exists(path: string): Promise<boolean> {
    return this.api.exists(this.folder.id, path);
  }

  delete(path: string): Promise<void> {
    return this.api.delete(this.folder.id, path);
  }

  async mkdir(_path: string): Promise<void> {
    // ディレクトリは write が作る（INV-4）。
  }
}
