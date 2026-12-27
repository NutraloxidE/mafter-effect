export interface DesktopFolder {
  /** main プロセスが発行した札。起動ごとに変わる。 */
  id: string;
  path: string;
  name: string;
  hasProject: boolean;
  /** パスから決まる、起動をまたいで同じ値。写しの置き場所の名前に使う。 */
  cacheKey: string;
}

/** §11.1 実フォルダーのプロジェクト。読み書きは main プロセスの NodeFs が行う。 */
export interface DesktopProjectFolders {
  /** OS のフォルダー選択。キャンセルなら null。 */
  pick(title: string): Promise<DesktopFolder | null>;
  /** 前回開いていたフォルダー。記録が無ければ null、見つからなければ missing。 */
  last(): Promise<DesktopFolder | { missing: string } | null>;
  /** 次回起動時に開くフォルダーを記録する（null でアプリ内保存に戻す）。 */
  remember(id: string | null): Promise<void>;
  read(id: string, path: string): Promise<Uint8Array>;
  write(id: string, path: string, data: Uint8Array): Promise<void>;
  list(id: string, dir: string): Promise<string[]>;
  exists(id: string, path: string): Promise<boolean>;
  /** 無ければ null。 */
  stat(id: string, path: string): Promise<{ size: number; mtimeMs: number } | null>;
  delete(id: string, path: string): Promise<void>;
}

declare global {
  interface Window {
    /** electron/preload.ts が contextBridge で公開する API。Web では undefined。 */
    mafterDesktop?: {
      isElectron: true;
      minimize(): void;
      toggleMaximize(): void;
      close(): void;
      isMaximized(): Promise<boolean>;
      onMaximizeChange(cb: (maximized: boolean) => void): () => void;
      postFeedback(payload: unknown): Promise<boolean>;
      projectFolders: DesktopProjectFolders;
    };
  }
}
