export interface PixelDiff {
  /** 縁（四角形の辺から 1.5px 以内）の最大差。 */
  edge: number;
  /** それ以外の最大差。 */
  inner: number;
  mean: number;
  /** 差が 3 を超えた画素の割合（%）。 */
  overPct: number;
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
