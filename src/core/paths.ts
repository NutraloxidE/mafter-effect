// §3 プロジェクト構造のパス定数。FS / zip は全てこの構成を共有する (INV-4)。

export const PROJECT_JSON = "project.json";

export const DIR_ASSETS = "assets";
export const DIR_ASSETS_FONTS = "assets/font";
export const DIR_COMPOSITIONS = "compositions";
export const DIR_SCRIPTS = "scripts";
export const DIR_PRESETS = "presets";
export const DIR_PRESETS_EASING = "presets/easing";
export const DIR_PRESETS_EXPRESSIONS = "presets/expressions";
export const DIR_PLUGINS = "plugins";

export function compositionDir(compId: string): string {
  return `${DIR_COMPOSITIONS}/${compId}`;
}

export function scriptPath(objectId: string, param: string): string {
  return `${DIR_SCRIPTS}/${objectId}/${param}.js`;
}

/** §9 Phase 0.5 — 共有 expression プリセット脚本（全レイヤーで path 共有） */
export function presetExpressionScriptPath(presetId: string): string {
  return `${DIR_PRESETS_EXPRESSIONS}/${presetId}.js`;
}

export function pluginDir(pluginId: string): string {
  return `${DIR_PLUGINS}/${pluginId}`;
}

export function pluginManifestPath(pluginId: string): string {
  return `${DIR_PLUGINS}/${pluginId}/plugin.json`;
}

export function pluginEntryPath(pluginId: string, entry: string): string {
  return `${DIR_PLUGINS}/${pluginId}/${entry}`;
}

const PROJECT_DIRS = [DIR_ASSETS, DIR_COMPOSITIONS, DIR_SCRIPTS, DIR_PRESETS, DIR_PLUGINS];

/**
 * §3 の構成に属するファイルか。実フォルダーには .git や README など、アプリのものではないファイルも
 * あるので、一覧・zip・削除の対象をここで絞る。
 */
export function isProjectPath(path: string): boolean {
  if (path === PROJECT_JSON) return true;
  const parts = path.split("/");
  return parts.length > 1 && PROJECT_DIRS.includes(parts[0]!);
}
