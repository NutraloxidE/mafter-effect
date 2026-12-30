// §27.3 pixelSorter — buffer→buffer コア（純関数・INV-1）。
// MV リポジトリの resources/shared/pixel-sort.wgsl と同じ並べ替え。

import type { RasterBuffer } from "./plugin";

export const PIXEL_SORT_DIRECTIONS = ["vertical", "horizontal"] as const;
export const PIXEL_SORT_METRICS = ["luma", "hue", "saturation", "red", "green", "blue"] as const;
export type PixelSortDirection = (typeof PIXEL_SORT_DIRECTIONS)[number];
export type PixelSortMetric = (typeof PIXEL_SORT_METRICS)[number];

export interface PixelSortParams {
  direction: PixelSortDirection;
  /** 並べ替えの基準。 */
  sortKey: PixelSortMetric;
  /** しきい値と比べる値。 */
  maskMetric: PixelSortMetric;
  thresholdLow: number;
  thresholdHigh: number;
  reverse: boolean;
  mix: number;
}

/** 並べ替えの基準は 10bit に丸める。同じ値の画素は元の順を保つ。 */
const KEY_MAX = 1023;

export function luminance(r: number, g: number, b: number): number {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

export function pixelSortMetric(r: number, g: number, b: number, metric: PixelSortMetric): number {
  switch (metric) {
    case "luma": return luminance(r, g, b);
    case "red": return r / 255;
    case "green": return g / 255;
    case "blue": return b / 255;
    default: {
      const high = Math.max(r, g, b);
      const delta = high - Math.min(r, g, b);
      if (delta === 0) return 0;
      if (metric === "saturation") return delta / high;
      const sector = high === r ? (g - b) / delta : high === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
      const hue = sector / 6;
      return hue - Math.floor(hue);
    }
  }
}

function cloneBuffer(buf: RasterBuffer): RasterBuffer {
  return {
    data: new Uint8ClampedArray(buf.data),
    width: buf.width,
    height: buf.height,
  };
}

function getPixel(data: Uint8ClampedArray, w: number, x: number, y: number): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
}

function setPixel(data: Uint8ClampedArray, w: number, x: number, y: number, rgba: [number, number, number, number]): void {
  const i = (y * w + x) * 4;
  data[i] = rgba[0];
  data[i + 1] = rgba[1];
  data[i + 2] = rgba[2];
  data[i + 3] = rgba[3];
}

export function blockAverage(buf: RasterBuffer, blockSize: number): RasterBuffer {
  const bs = Math.max(1, Math.round(blockSize));
  if (buf.width === 0 || buf.height === 0 || bs <= 1) return cloneBuffer(buf);
  const { data, width: w, height: h } = buf;
  const out = cloneBuffer(buf);
  for (let by = 0; by < h; by += bs) {
    for (let bx = 0; bx < w; bx += bs) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      let count = 0;
      for (let dy = 0; dy < bs && by + dy < h; dy++) {
        for (let dx = 0; dx < bs && bx + dx < w; dx++) {
          const rgba = getPixel(data, w, bx + dx, by + dy);
          sr += rgba[0];
          sg += rgba[1];
          sb += rgba[2];
          sa += rgba[3];
          count++;
        }
      }
      const avg: [number, number, number, number] = [
        Math.round(sr / count),
        Math.round(sg / count),
        Math.round(sb / count),
        Math.round(sa / count),
      ];
      for (let dy = 0; dy < bs && by + dy < h; dy++) {
        for (let dx = 0; dx < bs && bx + dx < w; dx++) {
          setPixel(out.data, w, bx + dx, by + dy, avg);
        }
      }
    }
  }
  return out;
}

export function isPixelSortIdentity(params: PixelSortParams): boolean {
  return params.mix <= 0 || params.thresholdLow > params.thresholdHigh;
}

/**
 * 行または列ごとに、しきい値の範囲に入った画素の連なりを基準の昇順に並べ替える。
 * 連なりは範囲外の画素でだけ切れる。alpha は元の位置に残す。
 */
export function processPixelSort(input: RasterBuffer, params: PixelSortParams): RasterBuffer {
  const out = cloneBuffer(input);
  const { data, width: w, height: h } = input;
  if (w === 0 || h === 0 || isPixelSortIdentity(params)) return out;

  const vertical = params.direction === "vertical";
  const length = vertical ? h : w;
  const lines = vertical ? w : h;
  const step = 4 * (vertical ? w : 1);
  const lineStep = 4 * (vertical ? 1 : w);
  // GPU 版と同じく 32bit 浮動小数で比べる（境界の値を含む）。
  const low = Math.fround(params.thresholdLow);
  const high = Math.fround(params.thresholdHigh);
  const { sortKey, maskMetric, reverse } = params;
  const mix = Math.min(1, params.mix);
  // 上位に基準、下位に元の位置を詰めると、数値の昇順がそのまま安定な並べ替えになる。
  const packed = new Float64Array(length);

  for (let line = 0; line < lines; line++) {
    const origin = line * lineStep;
    let start = 0;
    const flush = (end: number): void => {
      if (end - start > 1) {
        const run = packed.subarray(start, end).sort();
        for (let i = 0; i < run.length; i++) {
          const from = origin + (run[i]! % length) * step;
          const to = origin + (start + i) * step;
          for (let c = 0; c < 3; c++) {
            out.data[to + c] = mix === 1
              ? data[from + c]!
              : Math.round(data[to + c]! * (1 - mix) + data[from + c]! * mix);
          }
        }
      }
      start = end + 1;
    };
    for (let i = 0; i < length; i++) {
      const o = origin + i * step;
      const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!;
      const mask = pixelSortMetric(r, g, b, maskMetric);
      const f = Math.fround(mask);
      if (f < low || f > high) {
        flush(i);
        continue;
      }
      const key = Math.round(KEY_MAX * (sortKey === maskMetric ? mask : pixelSortMetric(r, g, b, sortKey)));
      packed[i] = (reverse ? KEY_MAX - key : key) * length + i;
    }
    flush(length);
  }
  return out;
}

export function canvasToRasterBuffer(canvas: HTMLCanvasElement): RasterBuffer {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { data: new Uint8ClampedArray(0), width: 0, height: 0 };
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { data: imageData.data, width: canvas.width, height: canvas.height };
}

export function rasterBufferToCanvas(buf: RasterBuffer): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = buf.width;
  canvas.height = buf.height;
  const ctx = canvas.getContext("2d");
  if (ctx && buf.width > 0 && buf.height > 0) {
    const copy = new Uint8ClampedArray(buf.data);
    const imageData = new ImageData(copy, buf.width, buf.height);
    ctx.putImageData(imageData, 0, 0);
  }
  return canvas;
}
