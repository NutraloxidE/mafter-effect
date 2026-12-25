// §11.4c 2D 文字を 1 枚の画像にする。配置は DOM 版（applyDraftText / renderPreciseText）と同じ計算を使う。

import type { Font } from "opentype.js";
import { parseTextProps, rgbaCss } from "../textRender";
import { resolveTextLayout, textBaselineY, textLineHeightPx } from "../textLayout";

export interface TextRaster {
  canvas: HTMLCanvasElement;
  /** 画像が占める範囲（object の local px）。 */
  x: number;
  y: number;
  w: number;
  h: number;
  /** DOM 版の文字 box。effect の範囲は、余白を含まないこちらで決まる。 */
  boxW: number;
  boxH: number;
}

/** Chrome が span の文字を置く高さ。フォントの ascent / descent だけを整数 px に丸める。 */
function domBaselineY(lineY: number, lineHeight: number, ctx: CanvasRenderingContext2D): number {
  const m = ctx.measureText("M");
  const ascent = Math.round(m.fontBoundingBoxAscent);
  const descent = Math.round(m.fontBoundingBoxDescent);
  return lineY + (lineHeight - ascent - descent) / 2 + ascent;
}

const MAX_RASTER_DIM = 4096;

/** `scale` は local 1px を何 px で描くか。`font` を渡すと輪郭（Best 品質）、null なら Canvas の文字（Draft）で描く。 */
export function rasterizeText(props: Record<string, unknown>, font: Font | null, precise: boolean, scale: number): TextRaster | null {
  const p = parseTextProps(props);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const cssFont = `${p.italic ? "italic" : "normal"} ${p.weight} ${p.size}px ${p.font}`;
  ctx.font = cssFont;
  const layoutFont = precise ? font : null;
  const { lines, bounds } = resolveTextLayout(
    p.text, p.size, p.tracking, p.leading, p.align, layoutFont, (char) => ctx.measureText(char).width, p.boxWidth, p.boxHeight,
  );
  const sampleChar = p.text.match(/\S/)?.[0];
  const baselines = lines.map((line) => (precise
    ? textBaselineY(line.y, p.size, p.leading, layoutFont, ctx, sampleChar)
    : domBaselineY(line.y, textLineHeightPx(p.size, p.leading), ctx)));
  const boxW = Math.max(1, bounds.maxX - bounds.minX);
  const boxH = Math.max(1, bounds.maxY - bounds.minY);

  const clips = p.boxWidth > 0 && p.boxHeight > 0;
  // 斜体や装飾の字は box からはみ出す。
  const pad = clips ? 0 : Math.ceil(p.size * 0.5 + p.strokeWidth);
  const x = bounds.minX - pad;
  const y = bounds.minY - pad;
  const w = Math.ceil(boxW + pad * 2);
  const h = Math.ceil(boxH + pad * 2);
  const s = Math.min(scale, MAX_RASTER_DIM / w, MAX_RASTER_DIM / h);
  canvas.width = Math.max(1, Math.round(w * s));
  canvas.height = Math.max(1, Math.round(h * s));

  ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, (-x * canvas.width) / w, (-y * canvas.height) / h);
  ctx.font = cssFont;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = rgbaCss(p.color);
  ctx.strokeStyle = rgbaCss(p.strokeColor);
  ctx.lineWidth = p.strokeWidth;
  lines.forEach((line, i) => {
    const baseline = baselines[i]!;
    for (const g of line.glyphs) {
      if (!g.char.trim()) continue;
      if (layoutFont) {
        const path = new Path2D(layoutFont.getPath(g.char, g.x, baseline, p.size).toPathData(2));
        if (p.strokeWidth > 0) ctx.stroke(path);
        ctx.fill(path);
      } else {
        if (p.strokeWidth > 0) ctx.strokeText(g.char, g.x, baseline);
        ctx.fillText(g.char, g.x, baseline);
      }
    }
  });
  return { canvas, x, y, w, h, boxW, boxH };
}
