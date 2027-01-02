import { parse as parseFont, type Font } from "opentype.js";
import type { Project } from "../core/schema";
import type { FileSystem } from "../fs/FileSystem";
import { BUILTIN_FONTS, BUILTIN_FONT_DIR, cssMatchWeight, primaryFontFamily } from "./builtinFonts";
import { publicAssetUrl } from "./publicAssetUrl";

/** meta.weight を持たない旧 project の font asset に与える既定 weight。 */
const DEFAULT_FONT_WEIGHT = 400;

/** 同梱フォントのバイト列は editor / export で共有する（renderer ごとに再 fetch しない）。 */
const builtinFontBuffers = new Map<string, Promise<ArrayBuffer | null>>();

function fetchBuiltinFontBuffer(file: string): Promise<ArrayBuffer | null> {
  let pending = builtinFontBuffers.get(file);
  if (!pending) {
    pending = (async () => {
      try {
        const resp = await fetch(publicAssetUrl(`${BUILTIN_FONT_DIR}/${file}`));
        if (!resp.ok) return null;
        return await resp.arrayBuffer();
      } catch {
        return null;
      }
    })();
    builtinFontBuffers.set(file, pending);
  }
  return pending;
}

function keyOf(family: string, weight: number): string {
  return `${primaryFontFamily(family)}|${weight}`;
}

/** §26.4.1 asset フォントの opentype パース結果キャッシュ。family×weight で引く。 */
export class FontOutlineCache {
  private readonly byKey = new Map<string, Font>();
  /** family → 登録済み weight 群（最近傍フォールバック用）。 */
  private readonly weightsByFamily = new Map<string, number[]>();
  private readonly byPath = new Map<string, Font>();

  /**
   * family×weight のアウトラインを返す。完全一致が無ければ同 family の最近傍 weight を使う
   * （3D 押し出しが 2D CSS と同じ face を見るため。§26.4.1）。
   */
  getFont(family: string, weight: number = DEFAULT_FONT_WEIGHT): Font | null {
    const fam = primaryFontFamily(family);
    const exact = this.byKey.get(keyOf(fam, weight));
    if (exact) return exact;
    const available = this.weightsByFamily.get(fam);
    if (!available || available.length === 0) return null;
    const best = cssMatchWeight(available, weight);
    return this.byKey.get(keyOf(fam, best)) ?? null;
  }

  parseBuffer(family: string, buffer: ArrayBuffer, weight: number = DEFAULT_FONT_WEIGHT): Font {
    const font = parseFont(buffer);
    this.register(family, weight, font);
    return font;
  }

  private register(family: string, weight: number, font: Font): void {
    const fam = primaryFontFamily(family);
    this.byKey.set(keyOf(fam, weight), font);
    const list = this.weightsByFamily.get(fam);
    if (!list) this.weightsByFamily.set(fam, [weight]);
    else if (!list.includes(weight)) list.push(weight);
  }

  /**
   * 同梱（built-in）フォントのアウトラインも登録する。@font-face は写し取り（foreignObject /
   * GPU 文字 / foreignObject 書き出し）の中では効かないため、precise はアウトライン描画で
   * 同じ字形・字送りになる必要がある。取得できなくても致命的ではない（従来の SVG <text> に戻る）。
   */
  async loadBuiltinFonts(): Promise<void> {
    await Promise.all(BUILTIN_FONTS.flatMap((def) => def.weights.map(async (w) => {
      if (this.byKey.has(keyOf(def.family, w.weight))) return;
      const buffer = await fetchBuiltinFontBuffer(w.file);
      if (!buffer) return;
      try {
        this.parseBuffer(def.family, buffer, w.weight);
      } catch {
        /* skip unreadable font */
      }
    })));
  }

  /** project.assets の font を FS から読み込む。family は meta.family またはファイル名 stem。 */
  async loadFromProject(project: Project, fs: FileSystem): Promise<void> {
    for (const asset of project.assets) {
      if (asset.kind !== "font") continue;
      if (this.byPath.has(asset.path)) continue;
      try {
        const buf = await fs.read(asset.path);
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        const family = primaryFontFamily(
          typeof asset.meta?.family === "string"
            ? asset.meta.family
            : asset.path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? asset.id,
        );
        const font = parseFont(ab);
        const weight = typeof asset.meta?.weight === "number" ? asset.meta.weight : DEFAULT_FONT_WEIGHT;
        this.byPath.set(asset.path, font);
        this.register(family, weight, font);
      } catch {
        /* skip unreadable font */
      }
    }
  }
}
