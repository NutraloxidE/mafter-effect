// §27.4.1 — 文字レイヤを「1 回だけ描いた画像 + 座標」で GPU 描画するための記述と shader。
//
// 毎フレーム DOM を写し取る代わりに、文字を使う倍率より大きく描いて保持し、位置・回転・拡縮・遠近・不透明度は
// GPU で掛ける。倍率は**そのフレームの変形だけ**から 2 倍刻みで決める。直前のフレームに依存しないので、
// どのフレームから書き出しても同じ画になる（INV-1 / INV-2）。

export interface GpuTextQuad {
  canvas: HTMLCanvasElement;
  /** 画面 px → texture 座標（0..1）の射影変換（列優先 3x3）。 */
  inverse: Float32Array<ArrayBuffer>;
  /** 描く範囲（画面 px・左, 上, 右, 下）。 */
  bounds: [number, number, number, number];
  opacity: number;
}

export interface TextRect { x: number; y: number; w: number; h: number }

export interface TextPlacement {
  /** local(x, y, 1) → 画面の同次座標（行優先 3x3）。 */
  forward: number[];
  /** 画面と重ならないなら null（描かなくてよい）。 */
  bounds: [number, number, number, number] | null;
  /** 1 local px が画面で占める最大の px 数。 */
  scale: number;
}

/** 実行時の切り替え（非直列化）。false = 従来経路、true = CPU で GL を動かす環境でも使う。 */
export function gpuTextMode(): unknown {
  return (globalThis as { __mafterGpuText?: unknown }).__mafterGpuText;
}

/** 計測用: 出力に使われた文字レイヤ数。 */
export function recordGpuTextDraw(): void {
  const g = globalThis as { __mafterGpuTextLayers?: number };
  g.__mafterGpuTextLayers = (g.__mafterGpuTextLayers ?? 0) + 1;
}

/** 4x4 サンプルの間隔がぼけない最大の画素数。これを超える文字は倍率を下げる。 */
const MAX_RASTER_PIXELS = 12_000_000;
const MAX_RASTER_SIDE = 4096;
/** これより視点に近い点を含むレイヤは射影が発散するので従来経路に任せる。 */
const MIN_W = 0.05;

/** CSS の `perspective`（中心は画面中央）と matrix3d を、平面 z=0 の射影変換にまとめる。 */
export function textPlacement(
  m: readonly number[],
  perspective: number | null,
  rect: TextRect,
  nw: number,
  nh: number,
): TextPlacement | null {
  if (m.length !== 16 || !m.every(Number.isFinite)) return null;
  // CSS と同じ: 画面中央を原点に w' = w - z / P。
  const k = perspective ? 1 / perspective : 0;
  const row = (i: number): [number, number, number] => [m[i]!, m[4 + i]!, m[12 + i]!];
  const X = row(0), Y = row(1), Z = row(2), W = row(3);
  const forward = [
    ...X.map((v, i) => v - (nw / 2) * k * Z[i]!),
    ...Y.map((v, i) => v - (nh / 2) * k * Z[i]!),
    ...W.map((v, i) => v - k * Z[i]!),
  ];
  const at = (x: number, y: number) => {
    const f = (r: number): number => forward[r]! * x + forward[r + 1]! * y + forward[r + 2]!;
    return { x: f(0), y: f(3), w: f(6) };
  };
  const xs: number[] = [];
  const ys: number[] = [];
  let scale = 0;
  for (const [x, y] of [
    [rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h],
  ] as const) {
    const p = at(x, y);
    if (!(p.w > MIN_W)) return null;
    const sx = p.x / p.w, sy = p.y / p.w;
    xs.push(sx);
    ys.push(sy);
    const a = (forward[0]! - forward[6]! * sx) / p.w, b = (forward[1]! - forward[7]! * sx) / p.w;
    const c = (forward[3]! - forward[6]! * sy) / p.w, d = (forward[4]! - forward[7]! * sy) / p.w;
    // 2x2 ヤコビ行列の最大特異値。
    const s = (a * a + b * b + c * c + d * d) / 2;
    const det = a * d - b * c;
    scale = Math.max(scale, Math.sqrt(s + Math.sqrt(Math.max(0, s * s - det * det))));
  }
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const x1 = Math.min(nw, Math.ceil(Math.max(...xs)));
  const y1 = Math.min(nh, Math.ceil(Math.max(...ys)));
  return { forward, bounds: x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null, scale };
}

/**
 * GPU 文字の raster キャッシュ key（§27.4.1）。見た目（contentKey に props / 品質 / フォント
 * アウトライン有無を含む）＋ローカル矩形＋倍率段＋撮り方だけを含める。world 行列や opacity は
 * 含めない＝動くだけの文字は raster を再利用する。
 */
export function gpuTextRasterKey(
  scale: number,
  rect: TextRect,
  contentKey: string,
  method: "native" | "foreignObject",
): string {
  return `${scale}|${method}|${rect.x},${rect.y},${rect.w},${rect.h}|${contentKey}`;
}

/** 画像化の倍率。使う倍率の 2〜4 倍（2 のべき乗）。大きすぎれば下げ、等倍にも足りなければ null。 */
export function textRasterScale(scale: number, rect: TextRect): number | null {
  // CSS から読む行列は有効 6 桁なので、1 や 2 をわずかに超えても段を上げない（毎フレーム描き直しになる）。
  let s = 2 ** (Math.ceil(Math.log2(scale) - 1e-4) + 1);
  const fits = (v: number): boolean =>
    rect.w * v <= MAX_RASTER_SIDE && rect.h * v <= MAX_RASTER_SIDE && rect.w * v * rect.h * v <= MAX_RASTER_PIXELS;
  while (!fits(s) && s > scale) s /= 2;
  return s >= scale && fits(s) ? s : null;
}

/** 画面 px → rect 内 0..1（下原点）の逆変換。縮退（真横を向いた面など）は null。 */
export function textInverse(forward: readonly number[], rect: TextRect): Float32Array<ArrayBuffer> | null {
  const [a, b, c, d, e, f, g, h, i] = forward as [
    number, number, number, number, number, number, number, number, number,
  ];
  const A = e * i - f * h, B = c * h - b * i, C = b * f - c * e;
  const D = f * g - d * i, E = a * i - c * g, F = c * d - a * f;
  const G = d * h - e * g, H = b * g - a * h, I = a * e - b * d;
  const det = a * A + b * D + c * G;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;
  // local → 0..1（v は texture の下原点に合わせて反転）。w の行を使って平行移動を畳む。
  const U = [A, B, C].map((v, n) => (v - rect.x * [G, H, I][n]!) / rect.w);
  const V = [D, E, F].map((v, n) => [G, H, I][n]! - (v - rect.y * [G, H, I][n]!) / rect.h);
  const Q = [G, H, I];
  return new Float32Array([0, 1, 2].flatMap((n) => [U[n]! / det, V[n]! / det, Q[n]! / det]));
}

export const TEXT_VERTEX_GLSL = `#version 300 es
precision highp float;
uniform vec4 uBounds;
uniform vec2 uSize;
void main() {
  vec2 p = mix(uBounds.xy, uBounds.zw, vec2(gl_VertexID & 1, gl_VertexID >> 1)) / uSize;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

// 1 画素の面積を 4x4 点で平均する（高い倍率の画像を縮めたときの縁の濃さを面積に合わせる）。
export const TEXT_FRAGMENT_GLSL = `#version 300 es
precision highp float;
uniform mat3 uInverse;
uniform vec2 uSize;
uniform sampler2D uTex;
uniform float uOpacity;
out vec4 fragColor;
vec2 uvAt(vec2 px) { vec3 q = uInverse * vec3(px, 1.0); return q.xy / q.z; }
void main() {
  vec2 px = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y);
  vec2 dx = (uvAt(px + vec2(0.5, 0.0)) - uvAt(px - vec2(0.5, 0.0))) * 0.25;
  vec2 dy = (uvAt(px + vec2(0.0, 0.5)) - uvAt(px - vec2(0.0, 0.5))) * 0.25;
  vec4 sum = vec4(0.0);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec2 uv = uvAt(px + (vec2(i, j) - 1.5) * 0.25);
    if (all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0)))) sum += textureGrad(uTex, uv, dx, dy);
  }
  fragColor = sum / 16.0 * uOpacity;
}`;
