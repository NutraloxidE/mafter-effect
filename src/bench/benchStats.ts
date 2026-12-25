export interface PixelDiff {
  /** 縁（四角形の辺から 1.5px 以内）の最大差。 */
  edge: number;
  /** それ以外の最大差。 */
  inner: number;
  mean: number;
  /** 差が 3 を超えた画素の割合（%）。 */
  overPct: number;
}

/**
 * 5x5 平均の差の最大。文字の縁の濃さは描き方ごとに違うので、1 画素ずつの差より位置や太さの違いが分かる
 * （bench-gpu-text-parity.mjs と同じ見方）。
 */
export function maxBoxDiff(base: Pick<ImageData, "data" | "width" | "height">[], other: Pick<ImageData, "data">[]): number {
  let box = 0;
  base.forEach(({ data: a, width: w, height: h }, k) => {
    const b = other[k]!.data;
    // 積分画像で 5x5 の和を取る。
    const sums = new Float64Array((w + 1) * (h + 1));
    for (let c = 0; c < 3; c++) {
      for (let y = 0; y < h; y++) {
        let row = 0;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4 + c;
          row += a[i]! - b[i]!;
          sums[(y + 1) * (w + 1) + x + 1] = sums[y * (w + 1) + x + 1]! + row;
        }
      }
      for (let y = 5; y <= h; y++) for (let x = 5; x <= w; x++) {
        const at = (yy: number, xx: number) => sums[yy * (w + 1) + xx]!;
        box = Math.max(box, Math.abs(at(y, x) - at(y - 5, x) - at(y, x - 5) + at(y - 5, x - 5)) / 25);
      }
    }
  });
  return +box.toFixed(1);
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1] ?? NaN;
}

export function isUnstable(runs: number[]): boolean {
  return Math.max(...runs) > Math.min(...runs) * 1.5;
}

export function diffPixels(
  base: Pick<ImageData, "data">[],
  other: Pick<ImageData, "data">[],
  edges: Uint8Array[],
): PixelDiff {
  let edge = 0, inner = 0, sum = 0, over = 0, pixels = 0;
  base.forEach(({ data: a }, k) => {
    const b = other[k]!.data, mask = edges[k]!;
    for (let i = 0; i < a.length; i += 4) {
      let m = 0;
      for (let c = 0; c < 4; c++) { const d = Math.abs(a[i + c]! - b[i + c]!); sum += d; if (d > m) m = d; }
      if (mask[i >> 2]) edge = Math.max(edge, m); else inner = Math.max(inner, m);
      if (m > 3) over++;
      pixels++;
    }
  });
  return { edge, inner, mean: +(sum / (pixels * 4)).toFixed(4), overPct: +(100 * over / pixels).toFixed(4) };
}
