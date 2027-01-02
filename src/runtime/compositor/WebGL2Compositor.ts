// GPU Raster Pipeline — Phase 2/3: WebGL2 合成 backend。
//
// スコープ:
//   - Phase 2: normal（source-over）z 順累積のみ GPU（fixed-function blendFunc・default FB 直書き）。
//   - Phase 3a: 非 normal の 15 CSS mix-blend-mode を ping-pong FBO の blend shader で GPU 化。
//     adjustment（調整レイヤー）は **非対応**として throw し、呼び出し側（compositeExportFrame）が
//     フレーム単位で Canvas2DCompositor へ fallback する（当面 CPU bridge）。
//   - matte は capture 段階で焼き込み済み（§5.4f）なので compositor の責務外。
//   - capture（foreignObject / perspective / nested）は据置き。ここは「合成」だけ。
//
// 設計:
//   - context は **プロセス単位で 1 つ**（module singleton）。レイヤー数に比例して増えない
//     （plan §8.1・受け入れ §6）。context lost / 生成失敗は capability=false 扱いで CPU へ。
//   - 同時に活きる WebGl2Compositor は 1 つ（nested は Canvas2D のまま）。再入は guard で弾く。
//   - alpha 規約:
//     * normal 高速パス: straight-alpha レイヤ canvas を UNPACK_PREMULTIPLY_ALPHA で premultiplied
//       texture 化 → blendFunc(ONE, ONE_MINUS_SRC_ALPHA) で source-over 累積（Phase 2・byte 一致検証済）。
//     * blend パス: レイヤ canvas は **straight** で upload、accumulator FBO は **premultiplied** RGBA8。
//       W3C Compositing & Blending の式（B(Cb,Cs) → csb=(1-αb)Cs+αb·B → source-over）を fragment で
//       明示計算。sRGB 空間のまま（linear 変換しない）＝ Canvas2D globalCompositeOperation と許容差内一致。
//       背景が不透明な comp では中間 alpha=1 のため premultiplied round-trip の精度損失は生じない。

import { gpuAdjustmentCapability } from "./gpuChainCapability";
import type { BlendMode } from "../../core/schema";
import type { ExportChain } from "../exportComposite";
import { hasEnabledLens } from "../effectRouting";
import type { RasterCompositor } from "./RasterCompositor";
import { GpuFilterRunner, gpuFilterOps } from "./gpuFilters";
import type { ResolvedEffect } from "../resolved";
import { TEXT_FRAGMENT_GLSL, TEXT_VERTEX_GLSL, gpuTextMode, recordGpuTextDraw, type GpuTextQuad } from "./gpuText";
import { RetainedSourceCache, recordSourceUse, retainedTextureBudget } from "./retainedSourceCache";
import { QUAD_FRAGMENT_GLSL, QUAD_VERTEX_GLSL, recordGpuQuadDraw, quadUniforms, type GpuQuad } from "./gpuQuad";

import type { Mat4 } from "../mat4";

const VERTEX_SRC = `#version 300 es
in vec2 aPos;
in vec2 aUv;
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// normal 高速パス（premultiplied texture の passthrough）。blend パスの最終 blit にも流用。
const FRAGMENT_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 fragColor;
void main() {
  fragColor = texture(uTex, vUv);
}`;

// blend パス: backdrop（premultiplied）と source（straight）から W3C 合成式で premultiplied 出力。
const BLEND_FRAGMENT_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uBackdrop;  // premultiplied accumulator
uniform sampler2D uSrc;       // straight-alpha source layer
uniform int uMode;
out vec4 fragColor;

vec3 unpremult(vec4 c) { return c.a > 0.0 ? c.rgb / c.a : vec3(0.0); }

float b_screen(float cb, float cs) { return cb + cs - cb * cs; }
float b_hardlight(float cb, float cs) {
  return cs <= 0.5 ? cb * (2.0 * cs) : b_screen(cb, 2.0 * cs - 1.0);
}
float b_softlight(float cb, float cs) {
  float d = cb <= 0.25 ? ((16.0 * cb - 12.0) * cb + 4.0) * cb : sqrt(cb);
  return cs <= 0.5 ? cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb)
                   : cb + (2.0 * cs - 1.0) * (d - cb);
}
float b_colordodge(float cb, float cs) {
  if (cb == 0.0) return 0.0;
  if (cs >= 1.0) return 1.0;
  return min(1.0, cb / (1.0 - cs));
}
float b_colorburn(float cb, float cs) {
  if (cb >= 1.0) return 1.0;
  if (cs == 0.0) return 0.0;
  return 1.0 - min(1.0, (1.0 - cb) / cs);
}
float sepChannel(int mode, float cb, float cs) {
  if (mode == 1) return cb * cs;                 // multiply
  if (mode == 2) return b_screen(cb, cs);        // screen
  if (mode == 3) return b_hardlight(cs, cb);     // overlay = hardlight(cs, cb)
  if (mode == 4) return min(cb, cs);             // darken
  if (mode == 5) return max(cb, cs);             // lighten
  if (mode == 6) return b_colordodge(cb, cs);    // color-dodge
  if (mode == 7) return b_colorburn(cb, cs);     // color-burn
  if (mode == 8) return b_hardlight(cb, cs);     // hard-light
  if (mode == 9) return b_softlight(cb, cs);     // soft-light
  if (mode == 10) return abs(cb - cs);           // difference
  if (mode == 11) return cb + cs - 2.0 * cb * cs; // exclusion
  return cs;                                     // normal
}

// 非分離 blend（hue/saturation/color/luminosity）— W3C の Lum/Sat 操作。
float lum(vec3 c) { return 0.3 * c.r + 0.59 * c.g + 0.11 * c.b; }
vec3 clipColor(vec3 c) {
  float l = lum(c);
  float n = min(min(c.r, c.g), c.b);
  float x = max(max(c.r, c.g), c.b);
  // 分母 0（全チャネル同値で l が範囲外に丸め出た場合）は 0/0=NaN → source alpha=0 でも 0*NaN で
  // backdrop を黒く潰す（#78 実測）。その時は灰色 l のまま。
  if (n < 0.0 && l - n > 0.0) c = l + (c - l) * l / (l - n);
  if (x > 1.0 && x - l > 0.0) c = l + (c - l) * (1.0 - l) / (x - l);
  return c;
}
vec3 setLum(vec3 c, float l) { return clipColor(c + (l - lum(c))); }
float sat(vec3 c) { return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }
// SetSat: 線形写像 (c-min)*s/(max-min) が W3C の min→0 / mid→(mid-min)s/(max-min) / max→s と一致。
vec3 setSat(vec3 c, float s) {
  float mn = min(min(c.r, c.g), c.b);
  float mx = max(max(c.r, c.g), c.b);
  float d = mx - mn;
  return d > 0.0 ? (c - mn) * s / d : vec3(0.0);
}

void main() {
  vec4 bpm = texture(uBackdrop, vUv);   // premultiplied backdrop
  float ab = bpm.a;
  vec3 cb = unpremult(bpm);
  vec4 s = texture(uSrc, vUv);          // straight source
  float as = s.a;
  vec3 cs = s.rgb;
  vec3 B;
  if (uMode >= 100) {
    if (uMode == 100) B = setLum(setSat(cs, sat(cb)), lum(cb));      // hue
    else if (uMode == 101) B = setLum(setSat(cb, sat(cs)), lum(cb)); // saturation
    else if (uMode == 102) B = setLum(cs, lum(cb));                 // color
    else B = setLum(cb, lum(cs));                                   // luminosity
  } else {
    B = vec3(sepChannel(uMode, cb.r, cs.r),
             sepChannel(uMode, cb.g, cs.g),
             sepChannel(uMode, cb.b, cs.b));
  }
  vec3 csb = mix(cs, B, ab);                        // (1-ab)*Cs + ab*B
  vec3 co = as * csb + bpm.rgb * (1.0 - as);        // premultiplied source-over
  float ao = as + ab * (1.0 - as);
  fragColor = vec4(co, ao);
}`;

// mosaic pass 1（downsample）: accumulator（premultiplied）から blockSize ごとの straight RGBA 平均を
// temp FBO（bw×bh）へ。CPU blockAverage（pixelSort.ts）と一致させるため **top-origin ブロック index** で
// 走査し、部分エッジブロックは範囲内ピクセルのみ（count）で平均する。
const MOSAIC_DOWN_FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform sampler2D uAccum; // premultiplied accumulator
uniform int uW;
uniform int uH;
uniform int uBs;
out vec4 fragColor;
vec3 unpremult(vec4 c) { return c.a > 0.0 ? c.rgb / c.a : vec3(0.0); }
void main() {
  int bx = int(gl_FragCoord.x);   // block col
  int bt = int(gl_FragCoord.y);   // block row（top-origin index）
  float sr = 0.0, sg = 0.0, sb = 0.0, sa = 0.0, cnt = 0.0;
  for (int dy = 0; dy < uBs; dy++) {
    int pyTop = bt * uBs + dy;
    if (pyTop >= uH) break;
    int yTex = uH - 1 - pyTop; // accumulator は bottom-origin
    for (int dx = 0; dx < uBs; dx++) {
      int px = bx * uBs + dx;
      if (px >= uW) break;
      vec2 uv = vec2((float(px) + 0.5) / float(uW), (float(yTex) + 0.5) / float(uH));
      vec4 c = texture(uAccum, uv);
      vec3 st = unpremult(c);
      sr += st.r; sg += st.g; sb += st.b; sa += c.a; cnt += 1.0;
    }
  }
  if (cnt <= 0.0) { fragColor = vec4(0.0); return; }
  fragColor = vec4(sr / cnt, sg / cnt, sb / cnt, sa / cnt); // straight avg
}`;

// mosaic pass 2（upsample）: temp（straight block avg）を full-res accumulator へ premultiplied で書き戻す。
const MOSAIC_UP_FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform sampler2D uTemp; // straight per-block avg
uniform int uH;
uniform int uBs;
uniform int uBw;
uniform int uBh;
out vec4 fragColor;
void main() {
  int px = int(gl_FragCoord.x);
  int yTex = int(gl_FragCoord.y);
  int pyTop = uH - 1 - yTex;
  int bx = px / uBs;
  int bt = pyTop / uBs;
  vec2 uv = vec2((float(bx) + 0.5) / float(uBw), (float(bt) + 0.5) / float(uBh));
  vec4 st = texture(uTemp, uv);
  fragColor = vec4(st.rgb * st.a, st.a); // premultiplied
}`;

/** blendMode を blend shader の mode id へ。normal=0 / 分離 1..11 / 非分離 100..103。 */
export function blendModeToGpuId(mode: BlendMode): number {
  switch (mode) {
    case "multiply": return 1;
    case "screen": return 2;
    case "overlay": return 3;
    case "darken": return 4;
    case "lighten": return 5;
    case "color-dodge": return 6;
    case "color-burn": return 7;
    case "hard-light": return 8;
    case "soft-light": return 9;
    case "difference": return 10;
    case "exclusion": return 11;
    case "hue": return 100;
    case "saturation": return 101;
    case "color": return 102;
    case "luminosity": return 103;
    default: return 0; // normal
  }
}

type WebGLLocation = WebGLUniformLocation;

interface MosaicState {
  down: WebGLProgram;
  up: WebGLProgram;
  tempTex: WebGLTexture;
  tempFbo: WebGLFramebuffer;
  tempW: number;
  tempH: number;
  dAPos: number;
  dAUv: number;
  dAccum: WebGLLocation | null;
  dW: WebGLLocation | null;
  dH: WebGLLocation | null;
  dBs: WebGLLocation | null;
  uAPos: number;
  uAUv: number;
  uTemp: WebGLLocation | null;
  uH: WebGLLocation | null;
  uBs: WebGLLocation | null;
  uBw: WebGLLocation | null;
  uBh: WebGLLocation | null;
}

interface BlendState {
  program: WebGLProgram;
  srcTex: WebGLTexture;
  // ping-pong accumulator（premultiplied RGBA8）。
  tex: [WebGLTexture, WebGLTexture];
  fbo: [WebGLFramebuffer, WebGLFramebuffer];
  allocW: number;
  allocH: number;
  aPos: number;
  aUv: number;
  uBackdrop: WebGLLocation | null;
  uSrc: WebGLLocation | null;
  uMode: WebGLLocation | null;
  mosaic: MosaicState | null;
}

/** 素材 + 座標で描く pass（gpuQuad.ts）。初めて使うときに作る。 */
interface QuadPass {
  program: WebGLProgram;
  /** attribute を使わない描画用の空の VAO。 */
  vao: WebGLVertexArrayObject;
  white: WebGLTexture;
  uQ: WebGLUniformLocation | null;
  uTex: WebGLUniformLocation | null;
}

interface TextPass {
  program: WebGLProgram;
  vao: WebGLVertexArrayObject;
  uBounds: WebGLUniformLocation | null;
  uSize: WebGLUniformLocation | null;
  uInverse: WebGLUniformLocation | null;
  uTex: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
}

interface GlState {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  quad: WebGLBuffer;
  tex: WebGLTexture;
  aPos: number;
  aUv: number;
  uTex: WebGLLocation | null;
  blend: BlendState | null;
  retained: RetainedSourceCache<WebGLTexture>;
  quadPass: QuadPass | null;
  textPass: TextPass | null;
  filters: GpuFilterRunner | null;
  /** CPU で GL を実行する環境か（広い blur は Chrome の filter より遅い）。 */
  software: boolean;
  maxTextureSize: number;
  maxViewportDims: Int32Array;
  broken: boolean;
}

let state: GlState | null = null;
let inUse = false;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("createShader failed");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error("compositor shader compile failed: " + (gl.getShaderInfoLog(sh) ?? ""));
  }
  return sh;
}

export function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("createProgram failed");
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error("compositor program link failed: " + (gl.getProgramInfoLog(program) ?? ""));
  }
  return program;
}

function makeAccumTexture(gl: WebGL2RenderingContext, w: number, h: number): WebGLTexture {
  const t = gl.createTexture();
  if (!t) throw new Error("createTexture failed");
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return t;
}

function isSoftwareGl(gl: WebGL2RenderingContext): boolean {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  return /swiftshader|llvmpipe|softpipe|basic render/i.test(name);
}

function ensureState(): GlState | null {
  if (state && !state.broken) return state;
  if (state && state.broken) disposeState();
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return null;
    const program = linkProgram(gl, VERTEX_SRC, FRAGMENT_SRC);
    const quad = gl.createBuffer();
    const tex = gl.createTexture();
    if (!quad || !tex) return null;
    // interleaved [aPos.xy, aUv.xy] × 4（triangle strip・正立クアッド）。
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
      -1, -1, 0, 0,
      1, -1, 1, 0,
      -1, 1, 0, 1,
      1, 1, 1, 1,
    ]), gl.STATIC_DRAW);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    const s: GlState = {
      canvas, gl, program, quad, tex,
      aPos: gl.getAttribLocation(program, "aPos"),
      aUv: gl.getAttribLocation(program, "aUv"),
      uTex: gl.getUniformLocation(program, "uTex"),
      blend: null,
      retained: new RetainedSourceCache<WebGLTexture>((t) => gl.deleteTexture(t)),
      quadPass: null,
      textPass: null,
      filters: null,
      software: isSoftwareGl(gl),
      maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
      maxViewportDims: gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array,
      broken: false,
    };
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); s.broken = true; releaseOwnerResidents(s); s.retained.clear(); });
    state = s;
    return s;
  } catch {
    return null;
  }
}

/** blend パス用リソース（program / src texture / ping-pong FBO）を必要時に確保・リサイズする。 */
function ensureBlendState(s: GlState, nw: number, nh: number): BlendState {
  const { gl } = s;
  if (!s.blend) {
    const program = linkProgram(gl, VERTEX_SRC, BLEND_FRAGMENT_SRC);
    const srcTex = gl.createTexture();
    if (!srcTex) throw new Error("createTexture(src) failed");
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    s.blend = {
      program, srcTex,
      tex: [gl.createTexture()!, gl.createTexture()!], // 下で allocate
      fbo: [gl.createFramebuffer()!, gl.createFramebuffer()!],
      allocW: 0, allocH: 0,
      aPos: gl.getAttribLocation(program, "aPos"),
      aUv: gl.getAttribLocation(program, "aUv"),
      uBackdrop: gl.getUniformLocation(program, "uBackdrop"),
      uSrc: gl.getUniformLocation(program, "uSrc"),
      uMode: gl.getUniformLocation(program, "uMode"),
      mosaic: null,
    };
  }
  const b = s.blend;
  if (b.allocW !== nw || b.allocH !== nh) {
    for (let i = 0; i < 2; i++) {
      gl.deleteTexture(b.tex[i]!);
      b.tex[i] = makeAccumTexture(gl, nw, nh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo[i]!);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, b.tex[i]!, 0);
    }
    b.allocW = nw;
    b.allocH = nh;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  return b;
}

/** mosaic pass 用リソース（down/up program + temp FBO）を必要時に確保・リサイズする。 */
function ensureMosaicState(s: GlState, b: BlendState, bw: number, bh: number): MosaicState {
  const { gl } = s;
  if (!b.mosaic) {
    const down = linkProgram(gl, VERTEX_SRC, MOSAIC_DOWN_FRAGMENT_SRC);
    const up = linkProgram(gl, VERTEX_SRC, MOSAIC_UP_FRAGMENT_SRC);
    b.mosaic = {
      down, up,
      tempTex: gl.createTexture()!, // 下で allocate
      tempFbo: gl.createFramebuffer()!,
      tempW: 0, tempH: 0,
      dAPos: gl.getAttribLocation(down, "aPos"),
      dAUv: gl.getAttribLocation(down, "aUv"),
      dAccum: gl.getUniformLocation(down, "uAccum"),
      dW: gl.getUniformLocation(down, "uW"),
      dH: gl.getUniformLocation(down, "uH"),
      dBs: gl.getUniformLocation(down, "uBs"),
      uAPos: gl.getAttribLocation(up, "aPos"),
      uAUv: gl.getAttribLocation(up, "aUv"),
      uTemp: gl.getUniformLocation(up, "uTemp"),
      uH: gl.getUniformLocation(up, "uH"),
      uBs: gl.getUniformLocation(up, "uBs"),
      uBw: gl.getUniformLocation(up, "uBw"),
      uBh: gl.getUniformLocation(up, "uBh"),
    };
  }
  const m = b.mosaic;
  if (m.tempW !== bw || m.tempH !== bh) {
    gl.deleteTexture(m.tempTex);
    m.tempTex = makeAccumTexture(gl, bw, bh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, m.tempFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, m.tempTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    m.tempW = bw;
    m.tempH = bh;
  }
  return m;
}

function ensureQuadPass(s: GlState): QuadPass {
  if (s.quadPass) return s.quadPass;
  const { gl } = s;
  const program = linkProgram(gl, QUAD_VERTEX_GLSL, QUAD_FRAGMENT_GLSL);
  const vao = gl.createVertexArray();
  if (!vao) throw new Error("createVertexArray failed");
  const white = makeAccumTexture(gl, 1, 1);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  s.quadPass = {
    program, vao, white,
    uQ: gl.getUniformLocation(program, "q"),
    uTex: gl.getUniformLocation(program, "uTex"),
  };
  return s.quadPass;
}

function ensureTextPass(s: GlState): TextPass {
  if (s.textPass) return s.textPass;
  const { gl } = s;
  const program = linkProgram(gl, TEXT_VERTEX_GLSL, TEXT_FRAGMENT_GLSL);
  const vao = gl.createVertexArray();
  if (!vao) throw new Error("createVertexArray failed");
  const loc = (name: string) => gl.getUniformLocation(program, name);
  return (s.textPass = {
    program, vao,
    uBounds: loc("uBounds"), uSize: loc("uSize"), uInverse: loc("uInverse"), uTex: loc("uTex"), uOpacity: loc("uOpacity"),
  });
}

function disposeState(): void {
  if (!state) return;
  try {
    const { gl } = state;
    releaseOwnerResidents(state);
    state.retained.clear();
    state.filters?.dispose();
    if (state.textPass) {
      gl.deleteProgram(state.textPass.program);
      gl.deleteVertexArray(state.textPass.vao);
    }
    if (state.quadPass) {
      gl.deleteProgram(state.quadPass.program);
      gl.deleteVertexArray(state.quadPass.vao);
      gl.deleteTexture(state.quadPass.white);
    }
    gl.deleteBuffer(state.quad);
    gl.deleteTexture(state.tex);
    gl.deleteProgram(state.program);
    if (state.blend) {
      gl.deleteProgram(state.blend.program);
      gl.deleteTexture(state.blend.srcTex);
      gl.deleteTexture(state.blend.tex[0]);
      gl.deleteTexture(state.blend.tex[1]);
      gl.deleteFramebuffer(state.blend.fbo[0]);
      gl.deleteFramebuffer(state.blend.fbo[1]);
      if (state.blend.mosaic) {
        gl.deleteProgram(state.blend.mosaic.down);
        gl.deleteProgram(state.blend.mosaic.up);
        gl.deleteTexture(state.blend.mosaic.tempTex);
        gl.deleteFramebuffer(state.blend.mosaic.tempFbo);
      }
    }
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  } catch { /* noop */ }
  state = null;
}

/** 書き出し終了時に、保持しているレイヤ texture を解放する（context と program は残す）。 */
export function releaseWebGl2RetainedSources(): void {
  if (inUse) return;
  state?.retained.clear();
  state?.filters?.releaseTargets();
}

/** 文字を GPU で描くか。CPU で GL を実行する環境では従来の写し取りに任せる。 */
export function canUseGpuText(): boolean {
  const mode = gpuTextMode();
  if (mode === false) return false;
  const s = ensureState();
  return s !== null && (mode === true || !s.software);
}

/**
 * 調整レイヤーの CSS/SVG filter を GPU で掛けるか。CPU で GL を実行する環境では Chrome の filter に任せる。
 * `globalThis.__mafterGpuFilters` = false で常に従来経路、true で常に GPU（非直列化・計測用）。
 */
export function canUseGpuFilters(effects: readonly { type: string; enabled: boolean }[]): boolean {
  const flag = (globalThis as { __mafterGpuFilters?: unknown }).__mafterGpuFilters;
  if (flag === false) return false;
  const s = ensureState();
  // レンズは SVG filter だと最近傍で読まれて粗くなるので、CPU で GL を実行する環境でも GPU の式で描く。
  return s !== null && (flag === true || !s.software || hasEnabledLens(effects));
}

/** §27.14.2 C1: opaque lease; only the owning compositor can access its texture. */
export interface ResidentLayerLease {
  readonly width: number;
  readonly height: number;
  release(): void;
}
interface ResidentLayer {
  owner: GlState;
  texture: WebGLTexture;
  bytes: number;
}
const residentLayers = new WeakMap<ResidentLayerLease, ResidentLayer>();
const ownerResidents = new WeakMap<GlState, Set<ResidentLayerLease>>();
const residentBytes = new WeakMap<GlState, number>();
const RESIDENT_LAYER_LIMIT = 64 * 1024 * 1024;

/** C3 warm cache 用: lease がまだ生存 texture を指しているか（context loss / release で false）。 */
export function isResidentLeaseActive(lease: ResidentLayerLease): boolean {
  return residentLayers.has(lease);
}

function releaseOwnerResidents(s: GlState): void {
  for (const lease of ownerResidents.get(s) ?? []) lease.release();
}

function reserveResident(s: GlState, bytes: number): (() => void) | null {
  if ((residentBytes.get(s) ?? 0) + bytes > RESIDENT_LAYER_LIMIT) return null;
  const release = retainedTextureBudget.reserve(bytes);
  if (!release) return null;
  residentBytes.set(s, (residentBytes.get(s) ?? 0) + bytes);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    residentBytes.set(s, (residentBytes.get(s) ?? 0) - bytes);
    release();
  };
}

function adoptResident(s: GlState, texture: WebGLTexture, w: number, h: number, release: () => void): ResidentLayerLease {
  let owned = ownerResidents.get(s);
  if (!owned) ownerResidents.set(s, owned = new Set());
  const lease: ResidentLayerLease = Object.freeze({
    width: w, height: h,
    release() {
      if (!residentLayers.delete(lease)) return;
      owned.delete(lease);
      try { s.gl.deleteTexture(texture); } finally { release(); }
    },
  });
  residentLayers.set(lease, {owner:s, texture, bytes:w*h*4});
  owned.add(lease);
  return lease;
}

/** One synchronous job, separate result storage (never the runner's scratch texture). */
export function renderResidentLayer(
  source: HTMLCanvasElement,
  effects: readonly ResolvedEffect[],
  frame: number,
  layerOpacity = 1,
): ResidentLayerLease | null {
  const { width: w, height: h } = source;
  if (inUse || w <= 0 || h <= 0 || !canUseGpuFilters(effects)) return null;
  const s = state;
  if (!s || s.broken || s.gl.isContextLost() || Math.max(w, h) > s.maxTextureSize) return null;
  const bytes = w * h * 4;
  const ops = gpuFilterOps(effects, { w, h, frame, layerOpacity });
  if (!ops?.length || ops.some(op => op.kind === "average" && op.block > 32)) return null;
  const exactOps = ops.map(op => op.kind === "average" ? { ...op, straightExact: true } : op);
  const release = reserveResident(s,bytes);
  if (!release) return null;
  let adopted = false;
  const { gl } = s;
  let input: WebGLTexture | null = null;
  let result: WebGLTexture | null = null;
  let fbo: WebGLFramebuffer | null = null;
  inUse = true;
  try {
    gl.activeTexture(gl.TEXTURE0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.disable(gl.DEPTH_TEST);
    input = makeAccumTexture(gl, w, h);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    result = makeAccumTexture(gl, w, h);
    fbo = gl.createFramebuffer();
    if (!fbo) return null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, result, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;
    s.filters ??= new GpuFilterRunner(gl, (vs, fs) => linkProgram(gl, vs, fs));
    s.filters.run(exactOps, { tex: input, w, h }, fbo);
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) return null;

    const lease = adoptResident(s,result,w,h,release);
    adopted = true;
    result = null;
    return lease;
  } catch {
    return null;
  } finally {
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(input);
      gl.deleteTexture(result);
      s.filters?.releaseTargets();
    } finally {
      if (!adopted) release();
      inUse = false;
    }
  }
}

/** WebGL2 backend が今このフレームで使えるか（context 準備 + 未使用）。 */
export function canUseWebGl2Compositor(): boolean {
  if (inUse) return false;
  return ensureState() !== null;
}

/**
 * WebGL2 合成 backend。construct → drawLayer*（全 normal）または drawLayerBlend*（blend 混在）→ finish
 * の 1 パスを想定。normal 高速パスと blend ping-pong パスは 1 フレーム内で混用しない（呼び出し側が
 * フレーム単位でどちらかを選ぶ）。adjustment は throw（呼び出し側が Canvas2D へ fallback）。
 */
export class WebGl2Compositor implements RasterCompositor {
  private readonly s: GlState;
  private readonly nw: number;
  private readonly nh: number;
  private readonly bgPremult: [number, number, number, number];
  private done = false;
  private blendUsed = false;
  private blendReadIdx = 0;

  constructor(nw: number, nh: number, bg: string, advanceRetainedFrame = true) {
    const s = ensureState();
    if (!s) throw new Error("WebGl2Compositor: no GL context");
    if (inUse) throw new Error("WebGl2Compositor: re-entrant use unsupported");
    inUse = true;
    this.s = s;
    this.nw = nw;
    this.nh = nh;
    if (advanceRetainedFrame) s.retained.beginFrame();
    const { gl, canvas } = s;
    canvas.width = nw;
    canvas.height = nh;
    gl.viewport(0, 0, nw, nh);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    // premultiplied source-over（normal 高速パス用）。
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const [r, g, b, a] = parseBg(bg);
    this.bgPremult = [r * a, g * a, b * a, a];
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.clearColor(this.bgPremult[0], this.bgPremult[1], this.bgPremult[2], this.bgPremult[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** normal 高速パス（Phase 2・byte 一致検証済）。default FB へ fixed-function source-over 累積。 */
  drawLayer(sub: HTMLCanvasElement, blendMode: BlendMode): void {
    if (blendMode !== "normal") throw new Error("WebGl2Compositor.drawLayer: non-normal blend requires drawLayerBlend");
    if (this.blendUsed) throw new Error("WebGl2Compositor: cannot mix normal fast path with blend path");
    if (sub.width === 0 || sub.height === 0) return;
    const { gl, program, tex, aPos, aUv, uTex } = this.s;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(program);
    gl.activeTexture(gl.TEXTURE0);
    this.bindSource(sub, tex, true);
    gl.uniform1i(uTex, 0);
    this.bindQuad(aPos, aUv);
    gl.enable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** C1 seam: full-frame normal blend. */
  drawResidentLayer(lease: ResidentLayerLease, mixed = false): boolean {
    if (lease.width !== this.nw || lease.height !== this.nh || this.s.gl.isContextLost()) return false;
    return this.drawResidentLayerAt(lease, 0, 0, mixed);
  }

  /** C2a: integer top-left translation, direct same-owner premultiplied binding. */
  drawResidentLayerAt(lease: ResidentLayerLease, x: number, y: number, mixed = false): boolean {
    const layer = residentLayers.get(lease);
    if (this.done || !layer || layer.owner !== this.s || this.s.broken
      || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || (!mixed && this.blendUsed)) return false;
    const { gl, program, aPos, aUv, uTex } = this.s;
    if (gl.isContextLost()) throw new Error("resident compositor context lost");
    // Fully clipped layers do not need to set a viewport (which is GLint sized).
    if (x >= this.nw || y >= this.nh || x + lease.width <= 0 || y + lease.height <= 0) return true;
    const max = this.s.maxViewportDims;
    if (lease.width > max[0]! || lease.height > max[1]!) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, mixed ? this.ensureBlendInit().fbo[this.blendReadIdx]! : null);
    gl.viewport(x, this.nh - y - lease.height, lease.width, lease.height);
    try {
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, layer.texture);
      gl.uniform1i(uTex, 0);
      this.bindQuad(aPos, aUv);
      gl.enable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (gl.isContextLost()) throw new Error("resident compositor context lost");
      return true;
    } finally {
      gl.viewport(0, 0, this.nw, this.nh);
    }
  }

  /** C2b: direct sampling of the same owner's bottom-origin premultiplied texture. */
  drawResidentLayerQuad(lease: ResidentLayerLease, matrix: Mat4, opacity: number, mixed: boolean): boolean {
    const layer = residentLayers.get(lease);
    if (this.done || !layer || layer.owner !== this.s || this.s.broken
      || (!mixed && this.blendUsed) || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) return false;
    const rect = {x:0,y:0,w:lease.width,h:lease.height};
    const uniforms = quadUniforms(matrix,rect,rect,[opacity,opacity,opacity,opacity],this.nw,this.nh,false);
    if (!uniforms || !uniforms.every(Number.isFinite)) return false;
    uniforms[21] = 1;
    const {gl} = this.s;
    if (gl.isContextLost()) throw new Error("resident compositor context lost");
    const pass = ensureQuadPass(this.s);
    gl.bindFramebuffer(gl.FRAMEBUFFER, mixed ? this.ensureBlendInit().fbo[this.blendReadIdx]! : null);
    gl.viewport(0,0,this.nw,this.nh);
    gl.useProgram(pass.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,layer.texture);
    gl.uniform1i(pass.uTex,0);
    gl.uniform4fv(pass.uQ,uniforms);
    gl.enable(gl.BLEND);
    gl.bindVertexArray(pass.vao);
    try {
      gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
      if (gl.isContextLost()) throw new Error("resident compositor context lost");
      return true;
    } finally { gl.bindVertexArray(null); }
  }

  /**
   * blend パス（Phase 3a）。ping-pong FBO で W3C 合成式を shader 実行。非 normal blend を1つでも含む
   * フレームは全レイヤを本メソッドで流す。normal は背面を読む必要が無いので、現在の accumulator へ
   * 固定機能の source-over で直接重ねる（ping-pong しない）。
   */
  drawLayerBlend(sub: HTMLCanvasElement, blendMode: BlendMode): void {
    if (this.done) throw new Error("WebGl2Compositor: finish already called");
    const { gl } = this.s;
    const b = this.ensureBlendInit();
    if (sub.width === 0 || sub.height === 0) return;

    const readIdx = this.blendReadIdx;
    if (blendMode === "normal") {
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo[readIdx]!);
      gl.viewport(0, 0, this.nw, this.nh);
      gl.useProgram(this.s.program);
      gl.activeTexture(gl.TEXTURE0);
      this.bindSource(sub, this.s.tex, true);
      gl.uniform1i(this.s.uTex, 0);
      this.bindQuad(this.s.aPos, this.s.aUv);
      gl.enable(gl.BLEND);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return;
    }
    const writeIdx = 1 - readIdx;
    // source を straight-alpha で upload。
    gl.activeTexture(gl.TEXTURE1);
    this.bindSource(sub, b.srcTex, false);

    gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo[writeIdx]!);
    gl.viewport(0, 0, this.nw, this.nh);
    gl.disable(gl.BLEND); // shader が完全な合成結果を書くので fixed-function blend は使わない。
    gl.useProgram(b.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, b.tex[readIdx]!);
    gl.uniform1i(b.uBackdrop, 0);
    gl.uniform1i(b.uSrc, 1);
    gl.uniform1i(b.uMode, blendModeToGpuId(blendMode));
    this.bindQuad(b.aPos, b.aUv);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    this.blendReadIdx = writeIdx;
  }

  /**
   * image / solid を素材 + 座標から normal 合成する。`mixed` は blend 経路（accumulator）を使うフレームか。
   * 素材が大きすぎる・保持の予算を超えるときは何も描かず false（呼び出し側が canvas で描く）。
   */
  drawQuad(quad: GpuQuad, mixed: boolean): boolean {
    const { gl, retained, maxTextureSize } = this.s;
    const { image } = quad;
    if (image && Math.max(image.width, image.height) > maxTextureSize) return false;
    const pass = ensureQuadPass(this.s);
    gl.activeTexture(gl.TEXTURE0);
    const tex = image
      ? retained.acquire(image.element, image.src, image.width * image.height * 4, () => {
        const t = makeAccumTexture(gl, 1, 1);
        // 素材は上原点のまま持つ（shader が texel を直接読む）。
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image.element);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        return t;
      }, true)
      : pass.white;
    if (!tex) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, mixed ? this.ensureBlendInit().fbo[this.blendReadIdx]! : null);
    gl.viewport(0, 0, this.nw, this.nh);
    gl.useProgram(pass.program);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(pass.uTex, 0);
    gl.uniform4fv(pass.uQ, quad.uniforms);
    gl.enable(gl.BLEND);
    gl.bindVertexArray(pass.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    recordGpuQuadDraw();
    return true;
  }

  /** 文字を保持 texture + 座標から normal 合成する。保持できなければ何も描かず false。 */
  drawText(quad: GpuTextQuad, mixed: boolean): boolean {
    const { gl, retained, maxTextureSize } = this.s;
    const { canvas } = quad;
    if (Math.max(canvas.width, canvas.height) > maxTextureSize) return false;
    const pass = ensureTextPass(this.s);
    gl.activeTexture(gl.TEXTURE0);
    const tex = retained.acquire(canvas, "text", Math.ceil((canvas.width * canvas.height * 16) / 3), () => {
      const t = makeAccumTexture(gl, 1, 1);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return t;
    }, true);
    if (!tex) return false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, mixed ? this.ensureBlendInit().fbo[this.blendReadIdx]! : null);
    gl.viewport(0, 0, this.nw, this.nh);
    gl.useProgram(pass.program);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(pass.uTex, 0);
    gl.uniform4f(pass.uBounds, ...quad.bounds);
    gl.uniform2f(pass.uSize, this.nw, this.nh);
    gl.uniformMatrix3fv(pass.uInverse, false, quad.inverse);
    gl.uniform1f(pass.uOpacity, quad.opacity);
    gl.enable(gl.BLEND);
    gl.bindVertexArray(pass.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    recordGpuTextDraw();
    return true;
  }

  /** レイヤの texture を現在の unit に bind する。保持済みなら転送しない（なければ `scratch` へ転送）。 */
  private bindSource(sub: HTMLCanvasElement, scratch: WebGLTexture, premultiply: boolean): void {
    const { gl, retained } = this.s;
    const upload = () => {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sub);
    };
    const kept = retained.acquire(sub, premultiply ? "premultiplied" : "straight", sub.width * sub.height * 4, () => {
      const t = makeAccumTexture(gl, 1, 1);
      upload();
      return t;
    });
    gl.bindTexture(gl.TEXTURE_2D, kept ?? scratch);
    if (kept) return;
    upload();
    recordSourceUse("uploads");
  }

  private bindQuad(aPos: number, aUv: number): void {
    const { gl, quad } = this.s;
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(aUv);
    gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8);
  }

  /** ping-pong 経路の初回初期化（accumulator[0] を背景 premultiplied で clear）。 */
  private ensureBlendInit(): BlendState {
    const { gl } = this.s;
    const b = ensureBlendState(this.s, this.nw, this.nh);
    if (!this.blendUsed) {
      this.blendReadIdx = 0;
      gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo[0]!);
      gl.disable(gl.BLEND);
      gl.clearColor(this.bgPremult[0], this.bgPremult[1], this.bgPremult[2], this.bgPremult[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);
      this.blendUsed = true;
    }
    return b;
  }

  /**
   * 調整レイヤーの effect chain（raster は mosaic、CSS/SVG filter は gpuFilters.ts の対応分）を
   * pre → raster → post の順で現在の accumulator に適用する。
   * 未対応 effect が来たら throw → 呼び出し側がフレーム単位で Canvas2D へ fallback。
   */
  async applyAdjustment(chain: ExportChain, _nw: number, _nh: number): Promise<void> {
    if (this.done) throw new Error("WebGl2Compositor: finish already called");
    const capability=gpuAdjustmentCapability(chain,"webgl2");
    if(!capability.ok) throw new Error("WebGL2 adjustment: "+capability.reason);
    this.ensureBlendInit();
    this.applyFilters(chain.preFilterEffects, chain.frame);
    for (const entry of chain.rasterChain) {
      const type = entry.effect.type;
      if (type === "mosaic") {
        const blockSize = Math.max(1, Math.round(numProp(entry.effect.props["blockSize"], 16)));
        this.applyMosaic(blockSize);
      } else {
        throw new Error(`WebGl2Compositor: raster effect '${type}' has no GPU pass`);
      }
    }
    this.applyFilters(chain.postFilterEffects, chain.frame);
  }

  private applyFilters(effects: ExportChain["preFilterEffects"], frame: number): void {
    const ops = gpuFilterOps(effects, { w: this.nw, h: this.nh, frame });
    if (!ops) throw new Error("WebGl2Compositor: filter effect has no GPU pass");
    if (ops.length === 0) return;
    const { gl } = this.s;
    const b = this.ensureBlendInit();
    const readIdx = this.blendReadIdx;
    const writeIdx = 1 - readIdx;
    this.s.filters ??= new GpuFilterRunner(gl, (vs, fs) => linkProgram(gl, vs, fs));
    this.s.filters.run(ops, { tex: b.tex[readIdx]!, w: this.nw, h: this.nh }, b.fbo[writeIdx]!);
    this.blendReadIdx = writeIdx;
    const g = globalThis as { __mafterGpuFilterPasses?: number };
    g.__mafterGpuFilterPasses = (g.__mafterGpuFilterPasses ?? 0) + ops.length;
  }

  /** mosaic（blockAverage）を 2 パス（downsample → upsample）で accumulator に適用。 */
  private applyMosaic(blockSize: number): void {
    if (blockSize <= 1) return; // CPU blockAverage と同じく no-op。
    const { gl } = this.s;
    const b = this.ensureBlendInit();
    const readIdx = this.blendReadIdx;
    const writeIdx = 1 - readIdx;
    const bw = Math.ceil(this.nw / blockSize);
    const bh = Math.ceil(this.nh / blockSize);
    const m = ensureMosaicState(this.s, b, bw, bh);
    gl.disable(gl.BLEND);

    // pass 1: accumulator[read] → temp（straight block avg）。
    gl.bindFramebuffer(gl.FRAMEBUFFER, m.tempFbo);
    gl.viewport(0, 0, bw, bh);
    gl.useProgram(m.down);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, b.tex[readIdx]!);
    gl.uniform1i(m.dAccum, 0);
    gl.uniform1i(m.dW, this.nw);
    gl.uniform1i(m.dH, this.nh);
    gl.uniform1i(m.dBs, blockSize);
    this.bindQuad(m.dAPos, m.dAUv);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // pass 2: temp → accumulator[write]（premultiplied）。
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo[writeIdx]!);
    gl.viewport(0, 0, this.nw, this.nh);
    gl.useProgram(m.up);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, m.tempTex);
    gl.uniform1i(m.uTemp, 0);
    gl.uniform1i(m.uH, this.nh);
    gl.uniform1i(m.uBs, blockSize);
    gl.uniform1i(m.uBw, bw);
    gl.uniform1i(m.uBh, bh);
    this.bindQuad(m.uAPos, m.uAUv);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    this.blendReadIdx = writeIdx;
  }

  /** C3: same-owner independent result, with stable replay snapshot. No await after finish. */
  finishResident(): {lease: ResidentLayerLease; snapshot: HTMLCanvasElement} | null {
    const {s,nw,nh} = this;
    const {gl} = s;
    const release = reserveResident(s,nw*nh*4);
    if (!release) { this.finish(false); return null; }
    let texture: WebGLTexture | null = null;
    let adopted = false;
    try {
      const canvas = this.finish(false);
      if (gl.isContextLost()) return null;
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      gl.activeTexture(gl.TEXTURE0);
      texture = makeAccumTexture(gl,nw,nh);
      gl.copyTexSubImage2D(gl.TEXTURE_2D,0,0,0,0,0,nw,nh);
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) return null;
      const snapshot = document.createElement("canvas");
      snapshot.width=nw; snapshot.height=nh;
      snapshot.getContext("2d")!.drawImage(canvas,0,0);
      const lease = adoptResident(s,texture,nw,nh,release);
      adopted = true;
      texture = null;
      return {lease,snapshot};
    } finally {
      gl.deleteTexture(texture);
      if (!adopted) release();
    }
  }

  finish(copyToCanvas2d = true): HTMLCanvasElement {
    if (this.done) throw new Error("WebGl2Compositor: finish already called");
    this.done = true;
    try {
      const { gl, canvas } = this.s;
      if (this.blendUsed) {
        // 最終 accumulator（premultiplied）を default FB に passthrough で blit（blend 無効 = 置換）。
        const b = this.s.blend!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.nw, this.nh);
        gl.disable(gl.BLEND);
        gl.useProgram(this.s.program);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, b.tex[this.blendReadIdx]!);
        gl.uniform1i(this.s.uTex, 0);
        this.bindQuad(this.s.aPos, this.s.aUv);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      gl.flush();
      // dev/bench 用: GPU 経路が実際に走ったフレーム数（描画・INV に無関係）。
      const g = globalThis as {
        __mafterGpuCompositorFrames?: number;
        __mafterGpuDirectSurfaceFrames?: number;
      };
      g.__mafterGpuCompositorFrames = (g.__mafterGpuCompositorFrames ?? 0) + 1;
      if (!copyToCanvas2d) {
        g.__mafterGpuDirectSurfaceFrames = (g.__mafterGpuDirectSurfaceFrames ?? 0) + 1;
        return canvas;
      }
      const out = document.createElement("canvas");
      out.width = this.nw;
      out.height = this.nh;
      // premultiplied な GL canvas を 2D canvas へ drawImage → straight alpha へ変換（ブラウザ処理）。
      out.getContext("2d")!.drawImage(canvas, 0, 0);
      return out;
    } finally {
      inUse = false;
    }
  }

  /** finish 前に例外離脱したときのロック解放（呼び出し側の catch で使用）。 */
  static releaseLock(): void {
    inUse = false;
  }
}

/** props の scalar 値を数値に（NaN/未定義は fallback）。 */
function numProp(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** "transparent" | "#rrggbb" | "rgb(...)" を [r,g,b,a] 0..1 に。未知は透明。 */
function parseBg(bg: string): [number, number, number, number] {
  if (!bg || bg === "transparent") return [0, 0, 0, 0];
  const hex = /^#([0-9a-f]{6})$/i.exec(bg);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const rgb = /rgba?\(([^)]+)\)/i.exec(bg);
  if (rgb) {
    const p = rgb[1]!.split(",").map((x) => parseFloat(x.trim()));
    return [(p[0] ?? 0) / 255, (p[1] ?? 0) / 255, (p[2] ?? 0) / 255, p[3] ?? 1];
  }
  return [0, 0, 0, 0];
}
