// §27.14 — 1 枚の画素 buffer に GPU 版の effect を掛ける。PNG 化した画を SVG filter で描き直す従来経路の代わり。

import { canvasToRasterBuffer } from "../pixelSort";
import type { RasterBuffer } from "../plugin";
import type { ResolvedEffect } from "../resolved";
import { GpuFilterRunner, gpuFilterOps, type GpuFilterContext } from "./gpuFilters";
import { canUseGpuFilters, linkProgram } from "./WebGL2Compositor";

interface Surface { tex: WebGLTexture; fbo: WebGLFramebuffer }
interface State { canvas: HTMLCanvasElement; gl: WebGL2RenderingContext; runner: GpuFilterRunner; source: Surface; result: Surface }

/** undefined = 未初期化、null = この環境では作れない。 */
let state: State | null | undefined;

function surface(gl: WebGL2RenderingContext): Surface {
  const tex = gl.createTexture();
  const fbo = gl.createFramebuffer();
  if (!tex || !fbo) throw new Error("gpuFilterBuffer: allocation failed");
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  return { tex, fbo };
}

function ensureState(): State | null {
  if (state?.gl.isContextLost()) state = undefined;
  if (state !== undefined) return state;
  state = null;
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false });
  if (!gl) return null;
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  state = { canvas, gl, runner: new GpuFilterRunner(gl, (vs, fs) => linkProgram(gl, vs, fs)), source: surface(gl), result: surface(gl) };
  return state;
}

/** GPU で掛けられないとき（未対応の effect、CPU で GL を実行する環境、失敗）は null。 */
export function applyEffectsOnGpu(
  buffer: RasterBuffer,
  effects: readonly ResolvedEffect[],
  ctx: GpuFilterContext,
): RasterBuffer | null {
  const { width: w, height: h } = buffer;
  if (w === 0 || h === 0 || !canUseGpuFilters(effects)) return null;
  const ops = gpuFilterOps(effects, ctx);
  if (!ops) return null;
  if (ops.length === 0) return buffer;
  try {
    const s = ensureState();
    if (!s) return null;
    const { gl, canvas, runner, source, result } = s;
    if (Math.max(w, h) > (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number)) return null;
    canvas.width = w;
    canvas.height = h;
    gl.activeTexture(gl.TEXTURE0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.bindTexture(gl.TEXTURE_2D, source.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, new ImageData(new Uint8ClampedArray(buffer.data), w, h));
    gl.bindTexture(gl.TEXTURE_2D, result.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    runner.run(ops, { tex: source.tex, w, h }, result.fbo);
    runner.releaseTargets();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, result.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    if (gl.isContextLost()) return null;
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    out.getContext("2d", { willReadFrequently: true })!.drawImage(canvas, 0, 0);
    return canvasToRasterBuffer(out);
  } catch {
    return null;
  }
}
