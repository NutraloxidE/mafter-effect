import type { Mat4 } from "../mat4";
import { MeshBufferCache, type MeshBufferStats } from "./geom3dMeshBufferCache";
import type { MeshData } from "./geom3dTypes";

/**
 * §5.5f 案 B — 素の WebGL（three.js 不使用）。§5.5f-2: **ページ全体で 1 context を共有する**。
 *
 * レイヤーごとの canvas は 2D canvas で、ここで描いた矩形を `drawImage` で受け取るだけ。
 * per-layer に context を持つと Chrome の上限（~16）を超えた分が黙って破棄されるうえ、
 * mesh の VBO も context ごとに持ち直しになる。1 context なら mesh の転送は最初の 1 回で済み、
 * 以後のフレームは行列などの uniform だけを送る。
 *
 * 投影は呼び出し側（geom3dDomApply.ts）が `mvp = Proj·cameraPre·worldTransform` として合成し、
 * このモジュールは行列を掛けるだけの薄い GL レイヤーに徹する。
 * ライティングは comp/world 空間の平行光（`uLightDirWorld`）を `uNormalMatrix`（= world の逆転置）で
 * 変換した法線と内積する＝オブジェクトを回転させると陰影が正しく面を横断する。
 */

const VERTEX_SRC = `
attribute vec3 aPosition;
attribute vec3 aNormal;
uniform mat4 uMVP;
uniform mat4 uNormalMatrix;
uniform vec3 uLightDirWorld;
uniform float uAmbient;
uniform vec4 uBaseColor;
uniform float uOpacity;
varying vec4 vColor;
void main() {
  vec3 nWorld = normalize((uNormalMatrix * vec4(aNormal, 0.0)).xyz);
  float ndotl = max(0.0, dot(nWorld, -normalize(uLightDirWorld)));
  float lighting = clamp(uAmbient + (1.0 - uAmbient) * ndotl, 0.0, 1.0);
  vColor = vec4(uBaseColor.rgb * lighting, uBaseColor.a) * uOpacity;
  gl_Position = uMVP * vec4(aPosition, 1.0);
}
`;

const FRAGMENT_SRC = `
precision mediump float;
varying vec4 vColor;
void main() {
  gl_FragColor = vColor;
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("createShader failed");
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`geom3d shader compile failed: ${info ?? "unknown"}`);
  }
  return shader;
}

function linkProgram(gl: WebGLRenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const program = gl.createProgram();
  if (!program) throw new Error("createProgram failed");
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`geom3d program link failed: ${info ?? "unknown"}`);
  }
  return program;
}

interface Geom3DStage {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  aPosition: number;
  aNormal: number;
  uMVP: WebGLUniformLocation | null;
  uNormalMatrix: WebGLUniformLocation | null;
  uLightDirWorld: WebGLUniformLocation | null;
  uAmbient: WebGLUniformLocation | null;
  uBaseColor: WebGLUniformLocation | null;
  uOpacity: WebGLUniformLocation | null;
  meshCache: MeshBufferCache;
  /** 現在の backing より大幅に小さい描画が続いた回数（巨大 export 後に縮めるため）。 */
  oversizedDraws: number;
}

// GPU buffer 予算（runtime-only）。全レイヤーで共有する 1 個の予算なので、1 フレームに出る mesh が
// 収まらないと毎フレーム全転送に戻る（LRU の総入れ替え）。3D text 数百個が収まる大きさにする。
const GPU_MESH_BUDGET_BYTES = 256 * 1024 * 1024;

const glStats: MeshBufferStats = { bufferUploads: 0 };
let drawPassCount = 0;

/** 累積 `bufferData` 呼び出し回数。op-count ゲート用（warm frame で増分 0）。 */
export function geom3DGlBufferUploadCount(): number {
  return glStats.bufferUploads;
}

export function resetGeom3DGlBufferUploadCount(): void {
  glStats.bufferUploads = 0;
}

/** 累積の canvas 描画回数（1 回 = 共有 context での描画 + 2D canvas への転写 1 回）。 */
export function geom3DGlDrawPassCount(): number {
  return drawPassCount;
}

let stage: Geom3DStage | null = null;
let contextEpoch = 0;

/** Nested same-frame reuse invalidation source for WebGL context loss/restore. */
export function geom3DGlContextEpoch(): number {
  return contextEpoch;
}

function createStage(): Geom3DStage | null {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    depth: true,
    stencil: true,
    // 描画直後に同じタスク内で 2D canvas へ転写するので、描画結果を残す必要はない。
    preserveDrawingBuffer: false,
  }) as WebGLRenderingContext | null;
  if (!gl) return null;
  // MeshData.indices は Uint32Array（text は数千頂点になりうるため 16bit の 65535 上限を超えうる）。
  // WebGL1 は既定で 16bit index のみなので拡張を要求する（主要ブラウザでほぼ標準対応）。
  if (!gl.getExtension("OES_element_index_uint")) return null;
  canvas.addEventListener("webglcontextlost", () => { contextEpoch++; });
  try {
    const program = linkProgram(gl, VERTEX_SRC, FRAGMENT_SRC);
    return {
      canvas,
      gl,
      program,
      aPosition: gl.getAttribLocation(program, "aPosition"),
      aNormal: gl.getAttribLocation(program, "aNormal"),
      uMVP: gl.getUniformLocation(program, "uMVP"),
      uNormalMatrix: gl.getUniformLocation(program, "uNormalMatrix"),
      uLightDirWorld: gl.getUniformLocation(program, "uLightDirWorld"),
      uAmbient: gl.getUniformLocation(program, "uAmbient"),
      uBaseColor: gl.getUniformLocation(program, "uBaseColor"),
      uOpacity: gl.getUniformLocation(program, "uOpacity"),
      meshCache: new MeshBufferCache(GPU_MESH_BUDGET_BYTES),
      oversizedDraws: 0,
    };
  } catch {
    return null;
  }
}

function getStage(): Geom3DStage | null {
  // 失われた context は復帰を待たず作り直す（他の WebGL 利用者が上限を超えて追い出した場合など）。
  if (stage && stage.gl.isContextLost()) stage = null;
  if (!stage) stage = createStage();
  return stage;
}

const SIZE_STEP = 64;
const SHRINK_AFTER_DRAWS = 240;

/** 作業 canvas を必要な大きさ以上に保つ。拡大は即時、縮小は小さい描画が続いたときだけ。 */
function fitStage(s: Geom3DStage, w: number, h: number): void {
  const needW = Math.ceil(w / SIZE_STEP) * SIZE_STEP;
  const needH = Math.ceil(h / SIZE_STEP) * SIZE_STEP;
  const { canvas } = s;
  if (canvas.width < needW || canvas.height < needH) {
    canvas.width = Math.max(canvas.width, needW);
    canvas.height = Math.max(canvas.height, needH);
    s.oversizedDraws = 0;
    return;
  }
  if (needW * needH * 4 >= canvas.width * canvas.height) {
    s.oversizedDraws = 0;
    return;
  }
  if (++s.oversizedDraws < SHRINK_AFTER_DRAWS) return;
  canvas.width = needW;
  canvas.height = needH;
  s.oversizedDraws = 0;
}

/** レイヤー canvas の画素メモリを手放す（要素の GC を待たない）。 */
export function releaseGeom3DGl(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

export interface Geom3DDraw {
  mesh: MeshData;
  /** Proj · cameraPre · worldTransform（呼び出し側が中立性込みで合成済み）。 */
  mvp: Mat4;
  /** 法線を world 空間へ運ぶ行列（= normalMatrix(worldTransform)）。 */
  normalMatrix: Mat4;
  baseColor: readonly [number, number, number, number];
  /** comp/world 空間の平行光方向（正規化は shader 側で行う）。 */
  lightDirWorld: readonly [number, number, number];
  ambient: number;
  /** 下に描いたものへ重ねる不透明度。1 なら上書き。 */
  opacity: number;
  /**
   * true = 直前までの depth を捨てて上に重ねる（別々の canvas を z 順に重ねたのと同じ結果）。
   * false = depth を共有して相互貫入させる（§5.5f-1 の canvas 共有）。
   */
  clearDepth: boolean;
}

/** 描く順に並べた 1 レイヤー分と、それが写る範囲（region と同じ座標系。null なら写らない）。 */
export interface Geom3DBoundedDraw {
  draw: Geom3DDraw;
  bounds: Geom3DRegion | null;
}

/** comp 全体を `fullW×fullH` px で描いたときの、実際に描く矩形（左上原点・整数 px）。 */
export interface Geom3DRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  fullW: number;
  fullH: number;
}

/**
 * draws を順に描き、結果を target（2D canvas・サイズは呼び出し側が設定済み）の (dstX, dstY) へ転写する。
 * target のそれ以外の画素は透明になる。region は写る範囲だけに絞って渡すこと — 転写のたびに作業 canvas
 * 全体の MSAA 解決が走るので、1 枚でも全面で描くと同じフレームの小さい canvas まで全部重くなる。
 * 戻り値 false は GL 未対応（呼び出し側は 2D フォールバックを検討）。
 */
export function renderGeom3D(target: HTMLCanvasElement, region: Geom3DRegion, dstX: number, dstY: number, draws: readonly Geom3DBoundedDraw[]): boolean {
  const s = getStage();
  if (!s) return false;
  const ctx = target.getContext("2d");
  if (!ctx) return false;
  const { gl } = s;
  fitStage(s, region.w, region.h);

  // 矩形を作業 canvas の左下へ寄せる。整数 px の平行移動なのでラスタ結果は全面描画と変わらない。
  gl.viewport(-region.x, region.y + region.h - region.fullH, region.fullW, region.fullH);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(0, 0, region.w, region.h);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.disable(gl.CULL_FACE); // §5.3: 巻き方向の厳密な一貫性を仮定しない（安全側）
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.useProgram(s.program);
  gl.enableVertexAttribArray(s.aPosition);
  gl.enableVertexAttribArray(s.aNormal);

  let first = true;
  for (const { draw: d, bounds } of draws) {
    if (!bounds) continue;
    const buffers = s.meshCache.getOrUpload(gl, d.mesh, glStats);
    if (!buffers) return false;
    // 重ねるたびに全面の depth / stencil を消すと画素数×レイヤー数の仕事になるので、写る範囲だけに絞る。
    gl.scissor(bounds.x - region.x, region.y + region.h - bounds.y - bounds.h, bounds.w, bounds.h);
    if (d.clearDepth && !first) gl.clear(gl.DEPTH_BUFFER_BIT);
    first = false;

    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.position);
    gl.vertexAttribPointer(s.aPosition, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normal);
    gl.vertexAttribPointer(s.aNormal, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.index);
    gl.uniformMatrix4fv(s.uMVP, false, d.mvp);
    gl.uniformMatrix4fv(s.uNormalMatrix, false, d.normalMatrix);
    gl.uniform3f(s.uLightDirWorld, d.lightDirWorld[0], d.lightDirWorld[1], d.lightDirWorld[2]);
    gl.uniform1f(s.uAmbient, d.ambient);
    gl.uniform4f(s.uBaseColor, d.baseColor[0], d.baseColor[1], d.baseColor[2], d.baseColor[3]);
    gl.uniform1f(s.uOpacity, d.opacity);

    if (d.opacity >= 1) {
      gl.drawElements(gl.TRIANGLES, buffers.indexCount, gl.UNSIGNED_INT, 0);
      continue;
    }
    // 半透明は「最前面だけ」を下の絵に重ねる（CSS opacity と同じく、文字の裏側は透けない）。
    // 1 回目で depth を確定し、2 回目は最前面と同じ深度だけを 1 画素 1 回（stencil）で合成する。
    gl.colorMask(false, false, false, false);
    gl.drawElements(gl.TRIANGLES, buffers.indexCount, gl.UNSIGNED_INT, 0);
    gl.colorMask(true, true, true, true);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.EQUAL, 0, 0xff);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
    gl.depthFunc(gl.EQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawElements(gl.TRIANGLES, buffers.indexCount, gl.UNSIGNED_INT, 0);
    gl.disable(gl.BLEND);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.STENCIL_TEST);
  }

  ctx.globalCompositeOperation = "copy";
  ctx.drawImage(s.canvas, 0, s.canvas.height - region.h, region.w, region.h, dstX, dstY, region.w, region.h);
  drawPassCount++;
  return !gl.isContextLost();
}
