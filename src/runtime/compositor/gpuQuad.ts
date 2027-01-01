// #78 — 単純 2D の image / solid レイヤを「元の素材 + 座標」のまま GPU へ渡すための記述と shader 本体。
//
// 全画面 canvas へ描いてから転送すると、動くレイヤは毎フレーム全画面分の転送になる。素材を 1 回だけ
// 転送して変形を GPU で行えば、毎フレーム送るのは座標だけになる。
//
// 画素は Canvas2D の drawImage / fillRect に合わせる:
//   - 縁は各辺までの距離から被覆率を出す。回転した縁の濃さは Canvas2D 自身も実行環境で変わる
//     （同じ Chromium の CPU 描画と GPU 描画で最大 64/255 違う・2026-12-24 実測）ので、完全一致はしない
//   - 回転していない画像の縁はぼかさず整数 px に丸める（Chrome の drawImage の規則）
//   - 双線形補間は shader で計算する（sampler の補間精度は GPU ごとに違う）
//   - 切り抜き（cover）の外の texel は混ぜない

import type { DirectImageCaptureSource } from "../directImageCapture";
import type { DirectSolidCaptureDescriptor } from "../directSolidCapture";
import { videoDrawRect } from "../directVideoCapture";
import type { Mat4 } from "../mat4";

export interface GpuQuadImage {
  element: HTMLImageElement;
  /** 要素の src が差し替わったら別素材として扱うための印。 */
  src: string;
  width: number;
  height: number;
}

export interface GpuQuad {
  image: GpuQuadImage | null;
  /**
   * uniform（vec4 × 6）:
   *   [0] 画面 px → 四角形内座標 (0..1) の線形部 u.x, u.y, v.x, v.y
   *   [1] 同じ変換の平行移動 u, v / 四角形の外接矩形の左上 px
   *   [2] 外接矩形の右下 px / 出力の幅, 高さ
   *   [3] 素材の切り抜き x, y, 幅, 高さ（texel）
   *   [4] 掛ける色（premultiplied・不透明度込み）
   *   [5] x = 縁を滑らかにするなら 1、y = WebGL resident 下原点 texture なら 1
   */
  uniforms: Float32Array<ArrayBuffer>;
}

export const GPU_QUAD_UNIFORM_FLOATS = 24;

/**
 * 実行時の切り替え（非直列化・A/B 計測用）。false = 全て従来の canvas 経路、
 * "unrotated" = 回転したレイヤだけ従来経路（縁の濃さを Canvas2D と揃えたいとき）。
 */
function quadMode(): unknown {
  return (globalThis as { __mafterGpuQuads?: unknown }).__mafterGpuQuads;
}

export function isGpuQuadsEnabled(): boolean {
  return quadMode() !== false;
}

/** 計測用: 出力に使われた quad レイヤ数。 */
export function recordGpuQuadDraw(): void {
  const g = globalThis as { __mafterGpuQuadLayers?: number };
  g.__mafterGpuQuadLayers = (g.__mafterGpuQuadLayers ?? 0) + 1;
}

/** 拡大時に描き直される SVG と、フレームを持ちうる GIF は対象外（1 回だけの転送では画が変わる）。 */
const RASTER_SRC = /^data:image\/(?:png|jpeg|webp|bmp)[;,]/;

export function isRetainableImageSrc(src: string): boolean {
  return RASTER_SRC.test(src);
}

let snapsImageEdges: boolean | null = null;

/**
 * 回転していない画像の縁を、このブラウザの Canvas2D が整数 px に丸めるか。Chrome は canvas を CPU で描くときは
 * 丸め、GPU で描くときは丸めずに滑らかにする。どちらになるかは環境次第なので、実際に描いて 1 回だけ調べる。
 */
function canvasSnapsImageEdges(): boolean {
  if (snapsImageEdges !== null) return snapsImageEdges;
  if (typeof document === "undefined") return true;
  const source = document.createElement("canvas");
  source.width = source.height = 8;
  const sctx = source.getContext("2d");
  // 小さい canvas は常に CPU で描かれるため、書き出しと同じ扱いになる大きさにする。
  const probe = document.createElement("canvas");
  probe.width = probe.height = 256;
  const ctx = probe.getContext("2d");
  if (!sctx || !ctx) return true;
  sctx.fillRect(0, 0, 8, 8);
  ctx.setTransform(1, 0, 0, 1, 100.5, 100.5);
  ctx.drawImage(source, 0, 0);
  const alpha = ctx.getImageData(100, 104, 1, 1).data[3]!;
  return (snapsImageEdges = alpha === 0 || alpha === 255);
}

/** 縮退（面積 0・非有限）は null。呼び出し側は従来の canvas 経路を使う。 */
export function quadUniforms(
  m: Mat4,
  dst: { x: number; y: number; w: number; h: number },
  crop: { x: number; y: number; w: number; h: number },
  tint: readonly [number, number, number, number],
  nw: number,
  nh: number,
  isImage: boolean,
): Float32Array<ArrayBuffer> | null {
  const ax = m[0] * dst.w, ay = m[1] * dst.w;
  const bx = m[4] * dst.h, by = m[5] * dst.h;
  const ox = m[0] * dst.x + m[4] * dst.y + m[12];
  const oy = m[1] * dst.x + m[5] * dst.y + m[13];
  const det = ax * by - ay * bx;
  if (!Number.isFinite(det + ox + oy) || Math.abs(det) < 1e-6) return null;
  const ux = by / det, uy = -bx / det, vx = -ay / det, vy = ax / det;
  const xs = [ox, ox + ax, ox + bx, ox + ax + bx];
  const ys = [oy, oy + ay, oy + by, oy + ay + by];
  const axisAligned = (Math.abs(ay) < 1e-9 && Math.abs(bx) < 1e-9) || (Math.abs(ax) < 1e-9 && Math.abs(by) < 1e-9);
  // Chrome は 1px 未満に縮んだ画像だけ、回転していなくても縁を滑らかにする。
  const snap = isImage && axisAligned && Math.hypot(ax, ay) >= 1 && Math.hypot(bx, by) >= 1 && canvasSnapsImageEdges();
  if (!axisAligned && quadMode() === "unrotated") return null;
  // 縦横とも半分以下に縮む <img> は、Chrome が縮小済みの復号画像から描く。素材の直接参照では再現できない。
  if (isImage && Math.max(Math.hypot(ax, ay) / crop.w, Math.hypot(bx, by) / crop.h) <= 0.5) return null;
  const lo = snap ? Math.round : Math.floor;
  const hi = snap ? Math.round : Math.ceil;
  const clamp = (v: number, hi: number) => Math.max(0, Math.min(hi, v));
  return new Float32Array([
    ux, uy, vx, vy,
    -(ux * ox + uy * oy), -(vx * ox + vy * oy),
    clamp(lo(Math.min(...xs)), nw), clamp(lo(Math.min(...ys)), nh),
    clamp(hi(Math.max(...xs)), nw), clamp(hi(Math.max(...ys)), nh), nw, nh,
    crop.x, crop.y, crop.w, crop.h,
    ...tint,
    snap ? 0 : 1, 0, 0, 0,
  ]);
}

export function solidQuad(d: DirectSolidCaptureDescriptor, nw: number, nh: number): GpuQuad | null {
  // rgbaCss と同じく色は 8bit に丸める。
  const channel = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255))) / 255;
  const a = Math.max(0, Math.min(1, d.color.a)) * d.opacity;
  const uniforms = quadUniforms(
    d.worldTransform,
    { x: 0, y: 0, w: d.size.x, h: d.size.y },
    { x: 0, y: 0, w: 1, h: 1 },
    [channel(d.color.r) * a, channel(d.color.g) * a, channel(d.color.b) * a, a],
    nw, nh, false,
  );
  return uniforms && { image: null, uniforms };
}

export function imageQuad(
  d: DirectImageCaptureSource,
  boxWidth: number,
  boxHeight: number,
  nw: number,
  nh: number,
): GpuQuad | null {
  const { image: element, opacity } = d;
  const src = element.getAttribute("src") ?? "";
  if (!element.complete || element.naturalWidth <= 0 || !isRetainableImageSrc(src)) return null;
  const r = videoDrawRect(element.naturalWidth, element.naturalHeight, boxWidth, boxHeight, d.fit);
  if (!r) return null;
  const uniforms = quadUniforms(
    d.worldTransform,
    { x: r.dx, y: r.dy, w: r.dw, h: r.dh },
    { x: r.sx, y: r.sy, w: r.sw, h: r.sh },
    [opacity, opacity, opacity, opacity],
    nw, nh, true,
  );
  return uniforms && {
    image: { element, src, width: element.naturalWidth, height: element.naturalHeight },
    uniforms,
  };
}

export const QUAD_VERTEX_GLSL = `#version 300 es
precision highp float;
uniform vec4 q[6];
void main() {
  vec2 c = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 p = mix(q[1].zw, q[2].xy, c) / q[2].zw;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

// 既存 pass と同じく framebuffer は下原点なので、画素の y を上原点へ直す。
export const QUAD_FRAGMENT_GLSL = `#version 300 es
precision highp float;
uniform vec4 q[6];
uniform sampler2D uTex;
out vec4 fragColor;

float coverage(vec2 uv) {
  if (q[5].x == 0.0) return 1.0;
  vec2 perPx = vec2(length(q[0].xy), length(q[0].zw));
  vec2 near = clamp(uv / perPx + 0.5, 0.0, 1.0);
  vec2 far = clamp((1.0 - uv) / perPx + 0.5, 0.0, 1.0);
  return near.x * near.y * far.x * far.y;
}

vec4 residentTexel(ivec2 p, ivec2 hi) {
  if (q[5].y > 0.5) p.y = hi.y - p.y;
  return texelFetch(uTex, p, 0);
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, q[2].w - gl_FragCoord.y);
  vec2 uv = vec2(dot(q[0].xy, px), dot(q[0].zw, px)) + q[1].xy;
  float cov = coverage(uv);
  if (cov <= 0.0) discard;
  vec2 t = clamp(q[3].xy + uv * q[3].zw, q[3].xy + 0.5, max(q[3].xy + 0.5, q[3].xy + q[3].zw - 0.5)) - 0.5;
  ivec2 hi = textureSize(uTex, 0) - 1;
  ivec2 i0 = clamp(ivec2(floor(t)), ivec2(0), hi);
  ivec2 i1 = min(i0 + 1, hi);
  vec2 f = clamp(t - vec2(i0), 0.0, 1.0);
  vec4 top = mix(residentTexel(i0, hi), residentTexel(ivec2(i1.x, i0.y), hi), f.x);
  vec4 bottom = mix(residentTexel(ivec2(i0.x, i1.y), hi), residentTexel(i1, hi), f.x);
  fragColor = mix(top, bottom, f.y) * q[4] * cov;
}`;

// 上の GLSL と同じ計算（WebGPU の framebuffer は上原点なので y の反転だけ無い）。
export const QUAD_WGSL = /* wgsl */ `
struct Quad { q: array<vec4f, 6> };
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: Quad;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let c = vec2f(f32(i & 1u), f32(i >> 1u));
  let p = mix(u.q[1].zw, u.q[2].xy, c) / u.q[2].zw;
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}

fn coverage(uv: vec2f) -> f32 {
  if (u.q[5].x == 0.0) { return 1.0; }
  let perPx = vec2f(length(u.q[0].xy), length(u.q[0].zw));
  let near = clamp(uv / perPx + 0.5, vec2f(0.0), vec2f(1.0));
  let far = clamp((1.0 - uv) / perPx + 0.5, vec2f(0.0), vec2f(1.0));
  return near.x * near.y * far.x * far.y;
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = vec2f(dot(u.q[0].xy, pos.xy), dot(u.q[0].zw, pos.xy)) + u.q[1].xy;
  let cov = coverage(uv);
  if (cov <= 0.0) { discard; }
  let crop = u.q[3];
  let t = clamp(crop.xy + uv * crop.zw, crop.xy + 0.5, max(crop.xy + 0.5, crop.xy + crop.zw - 0.5)) - 0.5;
  let hi = vec2i(textureDimensions(tex)) - 1;
  let i0 = clamp(vec2i(floor(t)), vec2i(0), hi);
  let i1 = min(i0 + 1, hi);
  let f = clamp(t - vec2f(i0), vec2f(0.0), vec2f(1.0));
  let top = mix(textureLoad(tex, i0, 0), textureLoad(tex, vec2i(i1.x, i0.y), 0), f.x);
  let bottom = mix(textureLoad(tex, vec2i(i0.x, i1.y), 0), textureLoad(tex, i1, 0), f.x);
  return mix(top, bottom, f.y) * u.q[4] * cov;
}
`;
