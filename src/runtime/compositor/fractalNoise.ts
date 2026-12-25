// SVG 仕様の feTurbulence と同じ乱数表（純関数・INV-1）。Chrome（Skia）も同じ手順で作る。

const SIZE = 256;
export const NOISE_TABLE_WIDTH = SIZE;
/** 0..3 行目 = channel ごとの勾配、4 行目 = 並べ替え表。 */
export const NOISE_TABLE_HEIGHT = 5;

function nextRandom(seed: number): number {
  const r = 16807 * (seed % 127773) - 2836 * Math.floor(seed / 127773);
  return r <= 0 ? r + 2147483647 : r;
}

/** RG32F の 256×5。 */
export function fractalNoiseTable(seedValue: number): Float32Array {
  const out = new Float32Array(SIZE * NOISE_TABLE_HEIGHT * 2);
  let seed = seedValue <= 0 ? -(seedValue % 2147483646) + 1 : Math.min(seedValue, 2147483646);
  const next = (): number => (seed = nextRandom(seed));
  for (let row = 0; row < 4; row++) {
    for (let i = 0; i < SIZE; i++) {
      const x = ((next() % 512) - 256) / 256;
      const y = ((next() % 512) - 256) / 256;
      const length = Math.hypot(x, y) || 1;
      out.set([x / length, y / length], (row * SIZE + i) * 2);
    }
  }
  const order = Array.from({ length: SIZE }, (_, i) => i);
  for (let i = SIZE - 1; i > 0; i--) {
    const j = next() % SIZE;
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  order.forEach((v, i) => { out[(4 * SIZE + i) * 2] = v; });
  return out;
}

/** stitchTiles="stitch" と同じく、範囲の端で継ぎ目が合うように周波数を直す。`cells` は範囲に入る格子の数。 */
export function stitchNoise(
  freqX: number,
  freqY: number,
  tile: { w: number; h: number } | null,
): { freqX: number; freqY: number; cells: [number, number] } {
  if (!tile) return { freqX, freqY, cells: [0, 0] };
  const fit = (freq: number, size: number): number => {
    const low = Math.floor(size * freq) / size;
    const high = Math.ceil(size * freq) / size;
    return low > 0 && freq / low < high / freq ? low : high;
  };
  const x = fit(freqX, tile.w);
  const y = fit(freqY, tile.h);
  return { freqX: x, freqY: y, cells: [Math.round(tile.w * x), Math.round(tile.h * y)] };
}
