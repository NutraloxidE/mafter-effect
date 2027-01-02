// §27.14 — effect の fragment shader。座標は top-origin の px（`pos()`）、画素は premultiplied。
//
// `uK` は描画先の縮尺（レイヤーの 1px が何 px か）。px 単位の量はレイヤーの px で渡し、式の中で換算する。

export const FILTER_VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// uOutH = 出力の高さ。範囲外は透明（Chrome の filter と同じ decal）。uSrc には線形補間の sampler が付く。
const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform sampler2D uLut;
uniform ivec2 uSize;
uniform float uOutH;
uniform float uK;
out vec4 o;
vec2 pos() { return vec2(gl_FragCoord.x, uOutH - gl_FragCoord.y); }
vec4 at(ivec2 p) {
  if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, uSize))) return vec4(0.0);
  return texelFetch(uSrc, ivec2(p.x, uSize.y - 1 - p.y), 0);
}
vec4 linearAt(vec2 p) {
  return textureLod(uSrc, vec2(p.x, float(uSize.y) - p.y) / vec2(uSize), 0.0);
}
bool outside(vec2 p) { return any(lessThan(p, vec2(0.0))) || any(greaterThan(p, vec2(uSize))); }
/** 変位後の読み出し。画面の外は透明。 */
vec4 warped(vec2 p) { return outside(p) ? vec4(0.0) : linearAt(p); }
vec3 straight(vec4 s) { return s.a > 0.0 ? s.rgb / s.a : vec3(0.0); }
const vec3 LUMA = vec3(0.213, 0.715, 0.072);
`;

const SMOOTH_AT = `
vec4 smoothAt(vec2 p) {
  ivec2 i = ivec2(floor(p));
  vec2 f = p - vec2(i);
  if (f == vec2(0.0)) return at(i);
  return mix(mix(at(i), at(i + ivec2(1, 0)), f.x), mix(at(i + ivec2(0, 1)), at(i + ivec2(1, 1)), f.x), f.y);
}`;

/**
 * feTurbulence type="fractalNoise"（SVG 仕様の Perlin noise）の `rows.x`・`rows.y` 番目の channel。
 * uLut = 256×5 の RG32F（0..3 行目が channel ごとの勾配、4 行目の r が並べ替え表）。
 */
const NOISE = `
uniform vec2 uFreq;
uniform int uOctaves;
/** 継ぎ目を合わせる幅（格子の数）。0 なら合わせない。 */
uniform ivec2 uStitch;
int perm(int i) { return int(texelFetch(uLut, ivec2(i & 255, 4), 0).r); }
float gradientDot(int i, int row, vec2 v) { return dot(texelFetch(uLut, ivec2(i & 255, row), 0).rg, v); }
vec3 fractalNoise(vec2 p) {
  vec3 sum = vec3(0.0);
  vec2 v = p * uFreq;
  ivec2 stitch = uStitch;
  float amp = 1.0;
  for (int i = 0; i < uOctaves; i++) {
    vec2 cell = floor(v);
    vec2 r0 = v - cell;
    vec2 r1 = r0 - 1.0;
    ivec2 b0 = ivec2(cell);
    ivec2 b1 = b0 + 1;
    if (stitch.x > 0) { if (b0.x >= stitch.x) b0.x -= stitch.x; if (b1.x >= stitch.x) b1.x -= stitch.x; }
    if (stitch.y > 0) { if (b0.y >= stitch.y) b0.y -= stitch.y; if (b1.y >= stitch.y) b1.y -= stitch.y; }
    int l0 = perm(b0.x), l1 = perm(b1.x);
    int b00 = perm(l0 + b0.y), b10 = perm(l1 + b0.y), b01 = perm(l0 + b1.y), b11 = perm(l1 + b1.y);
    vec2 s = r0 * r0 * (3.0 - 2.0 * r0);
    for (int c = 0; c < 3; c++) {
      float a = mix(gradientDot(b00, c, r0), gradientDot(b10, c, vec2(r1.x, r0.y)), s.x);
      float b = mix(gradientDot(b01, c, vec2(r0.x, r1.y)), gradientDot(b11, c, r1), s.x);
      sum[c] += mix(a, b, s.y) * amp;
    }
    v *= 2.0;
    stitch *= 2;
    amp *= 0.5;
  }
  return clamp((sum + 1.0) * 0.5, 0.0, 1.0);
}`;

/** 縁をぼかした mask。d は縁までの距離（内側が正）、s はぼかしの sigma。 */
const SOFT_EDGE = `
uniform float uFeather;
uniform vec2 uLayer;
float inside(float d) {
  if (uFeather <= 0.0) return clamp(d * uK + 0.5, 0.0, 1.0);
  return 1.0 / (1.0 + exp(-1.702 * d / uFeather));
}
/** mask 画像の外側は透明なので、ぼかすとレイヤーの縁も薄くなる。 */
float borderFade(vec2 q) {
  if (uFeather <= 0.0) return 1.0;
  return inside(q.x) * inside(uLayer.x - q.x) * inside(q.y) * inside(uLayer.y - q.y);
}`;

export const FILTER_FRAGMENTS = {
  chroma: `${HEAD}
uniform vec2 uShiftB;
uniform bool uSubpixel;
uniform vec2 uShift;
uniform bool uScreen;
vec4 shifted(vec2 by) {
  vec2 p = pos() - by;
  return uSubpixel ? warped(p) : at(ivec2(floor(p)));
}
void main() {
  vec4 s = at(ivec2(pos())), r = shifted(uShift), b = shifted(uShiftB);
  float a = 1.0 - (1.0 - r.a) * (1.0 - s.a) * (1.0 - b.a);
  vec3 c = uScreen ? vec3(r.r + s.r - r.r * s.r, s.g, b.b + s.b - b.b * s.b) : vec3(r.r, s.g, b.b);
  o = vec4(c, a) * s.a;
}`,
  gradient: `${HEAD}
uniform float uAmount;
void main() {
  vec4 s = at(ivec2(pos()));
  if (s.a == 0.0) { o = vec4(0.0); return; }
  float luma = floor(dot(s.rgb / s.a, LUMA) * 255.0 + 0.5);
  vec3 mapped = texelFetch(uLut, ivec2(int(luma), 0), 0).rgb * s.a;
  o = vec4(mapped * uAmount + s.rgb * (1.0 - uAmount), s.a);
}`,
  tint: `${HEAD}
uniform vec3 uBlack;
uniform vec3 uWhite;
uniform float uAmount;
void main() {
  vec4 s = at(ivec2(pos()));
  float cover = s.a * uAmount;
  vec3 mapped = clamp(uBlack + dot(straight(s), LUMA) * (uWhite - uBlack), 0.0, 1.0);
  o = vec4(mapped * cover + s.rgb * (1.0 - cover), cover + s.a * (1.0 - cover));
}`,
  posterize: `${HEAD}
uniform float uLevels;
void main() {
  vec4 s = at(ivec2(pos()));
  o = vec4(min(floor(straight(s) * uLevels), uLevels - 1.0) / (uLevels - 1.0) * s.a, s.a);
}`,
  scanlines: `${HEAD}
uniform float uPeriod;
uniform float uDark;
uniform float uGray;
uniform float uPhase;
uniform bool uVertical;
void main() {
  vec4 s = at(ivec2(pos()));
  vec2 q = pos() / uK;
  float t = mod((uVertical ? q.x : q.y) + uPhase, uPeriod);
  o = vec4(s.rgb * (floor(t) < uDark ? uGray : 1.0), s.a);
}`,
  grain: `${HEAD}${NOISE}
uniform float uAmount;
uniform bool uMono;
void main() {
  vec4 s = at(ivec2(pos()));
  vec3 n = fractalNoise(pos() / uK);
  if (uMono) n = vec3(0.33 * (n.r + n.g + n.b));
  vec4 g = clamp(s + uAmount * vec4(n, 1.0) - 0.5 * uAmount, 0.0, 1.0);
  o = vec4(min(g.rgb, vec3(g.a)), g.a) * s.a;
}`,
  // mosaicGridSnapFilter の 8bit 変位 tile（補間と丸めを含む）を式で再現する。
  mosaic: `${HEAD}
uniform float uBlock;
uniform float uTile;
float channel(float t) {
  float hi = (1.0 - 0.5 / uBlock) * 255.0, lo = (0.5 / uBlock) * 255.0;
  t = clamp(t, 0.0, uTile - 1.0);
  float i = floor(t);
  float a = floor(hi + (lo - hi) * (i / uTile) + 0.5);
  float b = floor(hi + (lo - hi) * (min(i + 1.0, uTile - 1.0) / uTile) + 0.5);
  return floor(mix(a, b, t - i) + 0.5) / 255.0;
}
void main() {
  vec2 c = pos();
  vec2 k = (mod(c - 0.5, uBlock) + 0.5) * uTile / uBlock - 0.5;
  o = at(ivec2(floor(c + uBlock * (vec2(channel(k.x), channel(k.y)) - 0.5))));
}`,
  // 出力 1px = 1 block。平均は最大 8×8 点の線形補間で求める。
  average: `${HEAD}
uniform float uBlock;
void main() {
  vec2 from = floor(pos()) * uBlock;
  vec2 span = min(vec2(uBlock), vec2(uSize) - from);
  ivec2 n = ivec2(clamp(ceil(span * 0.5), 1.0, 8.0));
  vec4 sum = vec4(0.0);
  for (int y = 0; y < n.y; y++) for (int x = 0; x < n.x; x++) sum += linearAt(from + (vec2(x, y) + 0.5) * span / vec2(n));
  o = sum / float(n.x * n.y);
}`,
  // Normal-layer CPU blockAverage uses straight RGBA bytes, not premultiplied RGB.
  // Exact per-texel reduction for bounded block sizes, including the partial edge block.
  averageStraight: `${HEAD}
uniform float uBlock;
void main() {
  ivec2 from = ivec2(floor(pos()) * uBlock);
  ivec2 span = min(ivec2(uBlock), uSize - from);
  vec4 sum = vec4(0.0);
  for (int y = 0; y < span.y; y++) for (int x = 0; x < span.x; x++) {
    vec4 s = at(from + ivec2(x,y));
    sum += floor(clamp(vec4(straight(s),s.a),0.0,1.0) * 255.0 + 0.5);
  }
  vec4 avg = floor(sum / float(span.x * span.y) + 0.5) / 255.0;
  o = vec4(avg.rgb * avg.a, avg.a);
}`,
  blocks: `${HEAD}
uniform float uBlock;
void main() { o = at(ivec2(floor(pos() / uBlock))); }`,
  // uLut = (中心からの距離, 重み)。先頭は中心、以降は隣り合う 2 画素を 1 回で読む組。
  blur: `${HEAD}${SMOOTH_AT}
uniform int uTaps;
uniform vec2 uAxis;
vec4 tap(vec2 p) {
  if (all(greaterThanEqual(p, vec2(0.5))) && all(lessThanEqual(p, vec2(uSize) - 0.5))) return linearAt(p);
  return smoothAt(p - 0.5);
}
void main() {
  vec2 p = pos();
  vec4 sum = at(ivec2(p)) * texelFetch(uLut, ivec2(0), 0).g;
  for (int i = 1; i < uTaps; i++) {
    vec2 t = texelFetch(uLut, ivec2(i, 0), 0).rg;
    sum += (tap(p + uAxis * t.x) + tap(p - uAxis * t.x)) * t.y;
  }
  o = sum;
}`,
  bright: `${HEAD}
uniform float uSlope;
uniform float uIntercept;
void main() {
  vec4 s = at(ivec2(pos()));
  o = vec4(clamp(straight(s) * uSlope + uIntercept, 0.0, 1.0) * s.a, s.a);
}`,
  // uLut = ぼかした明部（uSrc と同じ寸法）。
  glow: `${HEAD}
uniform vec3 uGain;
uniform vec3 uTint;
void main() {
  ivec2 p = ivec2(pos());
  vec4 s = at(p);
  vec4 g = texelFetch(uLut, ivec2(p.x, uSize.y - 1 - p.y), 0);
  g.rgb = min(g.rgb * uGain, vec3(g.a)) * uTint;
  o = s + g - s * g;
}`,
  displace: `${HEAD}
uniform float uScale;
uniform bool uCodeX;
uniform bool uMoveX;
uniform float uShift;
void main() {
  vec2 p = pos() - uShift * uK;
  if (outside(p)) { o = vec4(0.0); return; }
  int code = min(int((uCodeX ? p.x : p.y) / uK), textureSize(uLut, 0).x - 1);
  float moved = uScale * (texelFetch(uLut, ivec2(code, 0), 0).r - 0.5);
  float neutral = uScale * (128.0 / 255.0 - 0.5);
  vec2 d = uMoveX ? vec2(moved, neutral) : vec2(neutral, moved);
  o = at(ivec2(floor(p + d * uK)));
}`,
  // lensDistortion.ts の写像。倍率は CPU で求めてある。
  lens: `${HEAD}
uniform vec2 uCenter;
uniform float uAxisPx;
uniform float uA;
uniform float uB;
uniform bool uTan;
void main() {
  vec2 p = (pos() - uCenter * uK) / (uAxisPx * uK);
  float r = length(p);
  float source = (uTan ? tan(r * uA) : atan(r * uA)) * uB;
  o = warped(uCenter * uK + (r > 1e-6 ? p * (source / r) : p) * uAxisPx * uK);
}`,
  wave: `${HEAD}
uniform float uAmplitude;
uniform float uWavelength;
uniform float uPhase;
uniform bool uVertical;
void main() {
  vec2 q = pos() / uK;
  float d = uAmplitude * sin(6.283185307 * (uVertical ? q.y : q.x) / uWavelength + uPhase);
  o = warped((q + (uVertical ? vec2(d, 0.0) : vec2(0.0, d))) * uK);
}`,
  ripple: `${HEAD}
uniform vec2 uCenter;
uniform float uRadius;
uniform float uAmplitude;
uniform float uFrequency;
void main() {
  vec2 q = pos() / uK;
  vec2 d = q - uCenter;
  float r = length(d);
  if (r > 1e-6 && r < uRadius) {
    q += d / r * uAmplitude * (1.0 - r / uRadius) * sin(6.283185307 * uFrequency * r / uRadius);
  }
  o = warped(q * uK);
}`,
  turbulence: `${HEAD}${NOISE}
uniform float uScale;
uniform vec2 uBias;
uniform vec2 uOffset;
void main() {
  vec2 q = pos() / uK;
  vec2 n = clamp(fractalNoise(q - uOffset).rg + uBias, 0.0, 1.0);
  o = warped((q + uScale * (n - 0.5)) * uK);
}`,
  linearWipe: `${HEAD}${SOFT_EDGE}
/** 向き(xy) と、その向きで表示が終わる位置(z)。 */
uniform vec3 uEdge;
void main() {
  vec2 q = pos() / uK;
  o = at(ivec2(pos())) * inside(uEdge.z - dot(q, uEdge.xy)) * borderFade(q);
}`,
  angularWipe: `${HEAD}${SOFT_EDGE}
uniform vec2 uCenter;
/** 消える扇形の始まりの角度と広さ（radian）。 */
uniform vec2 uSector;
void main() {
  vec2 q = pos() / uK;
  vec2 d = q - uCenter;
  // 扇形の中が正。2 本の辺の半平面を、180 度以下なら共通部分、超えたら合併にする。
  vec2 a = vec2(cos(uSector.x), sin(uSector.x)), b = vec2(cos(uSector.x + uSector.y), sin(uSector.x + uSector.y));
  float fromA = a.x * d.y - a.y * d.x, fromB = d.x * b.y - d.y * b.x;
  float hidden = uSector.y <= 3.14159265 ? inside(fromA) * inside(fromB) : 1.0 - inside(-fromA) * inside(-fromB);
  o = at(ivec2(pos())) * (1.0 - hidden) * borderFade(q);
}`,
  // uLut = 1 タイル分の表示(1)・非表示(0)。
  dither: `${HEAD}
void main() {
  ivec2 q = ivec2(pos() / uK) % textureSize(uLut, 0);
  o = at(ivec2(pos())) * texelFetch(uLut, q, 0).r;
}`,
  // uLut = 帯ごとの変位（0.5 が無変位）。明るい画素だけを、傾けた帯に沿って引き延ばす。
  strips: `${HEAD}
uniform vec2 uLayer;
uniform float uAngle;
uniform float uWidth;
uniform float uScale;
uniform vec2 uGate;
void main() {
  vec4 s = at(ivec2(pos()));
  vec2 q = pos() / uK, d = q - uLayer * 0.5;
  float c = cos(uAngle), n = sin(uAngle);
  vec2 local = vec2(c * d.x + n * d.y, -n * d.x + c * d.y) + uLayer * 0.5;
  int strip = int(floor(local.x / uWidth));
  bool covered = strip >= 0 && strip < textureSize(uLut, 0).x && local.y >= 0.0 && local.y <= uLayer.y;
  float moved = covered ? uScale * (texelFetch(uLut, ivec2(strip, 0), 0).r - 0.5) : 0.0;
  float gate = clamp(dot(straight(s), vec3(0.2125, 0.7154, 0.0721)) * uGate.x + uGate.y, 0.0, 1.0);
  vec4 streak = warped((q + vec2(0.0, moved)) * uK) * gate;
  o = streak + s * (1.0 - gate) * (1.0 - streak.a);
}`,
  // uPad = 縮小側の余白（画面外へにじむ分）。
  down: `${HEAD}
uniform int uFactor;
uniform int uPad;
void main() {
  ivec2 base = (ivec2(pos()) - uPad) * uFactor;
  vec4 sum = vec4(0.0);
  for (int y = 0; y < uFactor; y++) for (int x = 0; x < uFactor; x++) sum += at(base + ivec2(x, y));
  o = sum / float(uFactor * uFactor);
}`,
  up: `${HEAD}${SMOOTH_AT}
uniform int uFactor;
uniform int uPad;
void main() {
  o = smoothAt(pos() / float(uFactor) + float(uPad) - 0.5);
}`,
} as const;

export type FilterPassName = keyof typeof FILTER_FRAGMENTS;
