// §11.4c 再生中のプレビューを 1 枚の WebGL2 canvas に描く。素材（画像・文字・3D 文字のメッシュ）は GPU に置いたまま、
// 毎フレーム送るのは座標などの uniform と動画の新しいコマだけにする。解決値は DOM 版と同じ `resolve()` の出力を使う。
//
// 座標: comp の合成先は GL の向き（下が原点）、画像・文字・動画は転送したままの向き（上が原点）で持ち、
// 描くときの uv で吸収する。色は全て premultiplied。

import type { ObjectId, RGBA, TimelineComposition } from "../../core/schema";
import { blendModeToGpuId, BLEND_OVER_GLSL, isSoftwareGl, linkProgram } from "../compositor/WebGL2Compositor";
import { GpuFilterRunner, gpuFilterPadding, gpuPreviewFilterOps, scaleFilterOps, type GpuFilterOp } from "../compositor/gpuFilters";
import { compChildFrame, isCompNestDepthAllowed } from "../compLayer";
import { videoDrawRect, type VideoFit } from "../directVideoCapture";
import type { FontOutlineCache } from "../fontOutlineCache";
import { compPixelProjection, geom3DDrawBounds, geom3DTextDraw, prepareGeom3DText } from "../geom3d/geom3dDomApply";
import { resolveGeom3DCanvasHosts, toGeom3DLayerInfo } from "../geom3d/geom3dCanvasGroup";
import type { Geom3DDraw } from "../geom3d/geom3dGl";
import { MeshBufferCache } from "../geom3d/geom3dMeshBufferCache";
import { parseGeom3DParams } from "../geom3d/geom3dParams";
import type { ImageAssetCache } from "../imageAssetCache";
import { identity, multiply, translation, type Mat4 } from "../mat4";
import { resolve, type ExpressionEvaluator } from "../resolve";
import type { ResolvedComponent, ResolvedObject, ResolvedScene } from "../resolved";
import { getPresentedMediaTimeSec } from "../videoPresentedClock";
import { rasterizeText } from "./previewText";
import { gpuPreviewUnsupportedReason } from "./support";

/** 外側の comp レイヤーから順の [object id, component 番号]。 */
export type LayerPath = readonly (readonly [ObjectId, number])[];

export interface GpuPreviewSources {
  images: ImageAssetCache;
  fonts: FontOutlineCache;
  comps: ReadonlyMap<string, TimelineComposition>;
  evaluators: ReadonlyMap<string, ExpressionEvaluator>;
  textQuality: "draft" | "precise";
  videoAt: (path: LayerPath) => HTMLVideoElement | null;
}

interface Rect { x: number; y: number; w: number; h: number }
interface Texture { tex: WebGLTexture; w: number; h: number }
interface Target extends Texture { fbo: WebGLFramebuffer }
interface Multisample { fbo: WebGLFramebuffer; color: WebGLRenderbuffer; depth: WebGLRenderbuffer; w: number; h: number }
interface TextTexture extends Texture { rect: Rect; boxW: number; boxH: number; usedAt: number }
interface VideoTexture extends Texture { stamp: string; usedAt: number }
interface ImageTexture extends Texture { url: string }
interface CompTexture { target: Target; comp: TimelineComposition; frame: number; scale: number; epoch: number; usedAt: number }

interface QuadItem {
  kind: "quad";
  tex: WebGLTexture | null;
  rect: Rect;
  /** 素材の切り抜き（0..1、u0, v0, 幅, 高さ）。 */
  uv: readonly [number, number, number, number];
  color: readonly [number, number, number, number];
  mipmap?: boolean;
}
interface MeshItem { kind: "mesh"; draw: Geom3DDraw }
type Item = QuadItem | MeshItem;

/** GL の向き（下が原点）の px 矩形。 */
interface Box { x: number; y: number; w: number; h: number }

/** comp 1 つを描いている途中の状態。3D 文字を描く間だけ `meshArea` の中の絵が MSAA 側にあり、他で要るときに texture へ戻す。 */
interface Canvas {
  w: number;
  h: number;
  /** comp の 1px を何 px で描いているか。 */
  scale: number;
  target: Target;
  /** この comp の 3D 文字がすべて収まる範囲。全面の MSAA の往復を避けるため、ここだけを写す。 */
  meshArea: Box | null;
  onMultisample: boolean;
  depthGroup: string | null;
}

interface CompContext {
  path: LayerPath;
  frame: number;
  fps: number;
  depth: number;
  scale: number;
}

const GEOMETRY_BUDGET_BYTES = 256 * 1024 * 1024;
/** 使われなくなった文字・動画・comp の texture を手放すまでのフレーム数。 */
const KEEP_FRAMES = 240;
const MAX_TEXT_TEXTURES = 256;
const MAX_TEXT_SCALE = 4;
/** プレビューのぼかしは、これを超えたら縮小してから掛ける。 */
const FULL_RES_BLUR_SIGMA = 12;
const FULL_RES_EFFECT_PX = 512 * 1024;
const FULL_UV = [0, 0, 1, 1] as const;
const FLIPPED_UV = [0, 1, 1, -1] as const;
const OPAQUE = [1, 1, 1, 1] as const;

const QUAD_VERTEX = `#version 300 es
uniform mat4 uMvp;
uniform vec4 uRect;
uniform vec2 uGrow;
out vec2 vT;
void main() {
  vec2 t = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vT = t + (t * 2.0 - 1.0) * uGrow;
  vec4 p = uMvp * vec4(uRect.xy + vT * uRect.zw, 0.0, 1.0);
  gl_Position = vec4(p.xy, 0.0, p.w);
}`;

// 縁は、画面上での縁までの距離から被覆率を出して滑らかにする。
const QUAD_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vT;
uniform sampler2D uTex;
uniform vec4 uUv;
uniform vec4 uColor;
uniform bool uTextured;
uniform bool uSmooth;
out vec4 o;
void main() {
  vec4 c = uColor;
  if (uTextured) c *= texture(uTex, uUv.xy + clamp(vT, 0.0, 1.0) * uUv.zw);
  if (uSmooth) {
    vec2 d = min(vT, 1.0 - vT) / max(fwidth(vT), vec2(1e-9));
    vec2 a = clamp(d + 0.5, 0.0, 1.0);
    c *= a.x * a.y;
  }
  o = c;
}`;

const MESH_VERTEX = `#version 300 es
in vec3 aPosition;
in vec3 aNormal;
uniform mat4 uMVP;
uniform mat4 uNormalMatrix;
uniform vec3 uLightDirWorld;
uniform float uAmbient;
uniform vec4 uBaseColor;
uniform float uOpacity;
out vec4 vColor;
void main() {
  vec3 nWorld = normalize((uNormalMatrix * vec4(aNormal, 0.0)).xyz);
  float ndotl = max(0.0, dot(nWorld, -normalize(uLightDirWorld)));
  float lighting = clamp(uAmbient + (1.0 - uAmbient) * ndotl, 0.0, 1.0);
  vColor = vec4(uBaseColor.rgb * lighting, uBaseColor.a) * uOpacity;
  gl_Position = uMVP * vec4(aPosition, 1.0);
}`;

const MESH_FRAGMENT = `#version 300 es
precision mediump float;
in vec4 vColor;
out vec4 o;
void main() { o = vColor; }`;

const FULLSCREEN_VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const COPY_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
out vec4 o;
void main() { o = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0); }`;

const BLEND_FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform sampler2D uBackdrop;
uniform float uOpacity;
uniform int uMode;
out vec4 o;
${BLEND_OVER_GLSL}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 s = texelFetch(uSrc, p, 0);
  o = blendOver(texelFetch(uBackdrop, p, 0), vec4(unpremult(s), s.a * uOpacity), uMode);
}`;

/** effect の shader を再生前に作っておくための一式。値は何でもよい。 */
const WARM_UP_OPS = (): GpuFilterOp[] => gpuPreviewFilterOps([
  { type: "blur", enabled: true, props: { blurriness: 1 } },
  { type: "blur", enabled: true, props: { blurriness: 20 } },
  { type: "chromaSplit", enabled: true, props: {} },
  { type: "gradientMap", enabled: true, props: {} },
  { type: "mosaicLite", enabled: true, props: {} },
  { type: "hyperGlow", enabled: true, props: { radius: 1 } },
  { type: "glitchSlice", enabled: true, props: {} },
], 8, 8) ?? [];

class Shader {
  readonly program: WebGLProgram;
  private readonly locations = new Map<string, WebGLUniformLocation | null>();
  constructor(private readonly gl: WebGL2RenderingContext, vertex: string, fragment: string) {
    this.program = linkProgram(gl, vertex, fragment);
  }
  loc(name: string): WebGLUniformLocation | null {
    let l = this.locations.get(name);
    if (l === undefined) this.locations.set(name, (l = this.gl.getUniformLocation(this.program, name)));
    return l;
  }
}

export class GpuPreviewRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly quad: Shader;
  private readonly mesh: Shader;
  private readonly copy: Shader;
  private readonly blend: Shader;
  private readonly emptyVao: WebGLVertexArrayObject | null;
  private readonly meshVao: WebGLVertexArrayObject | null;
  private readonly filters: GpuFilterRunner;
  private readonly meshes = new MeshBufferCache(GEOMETRY_BUDGET_BYTES);
  private readonly samples: number;

  private freeTargets: { target: Target; usedAt: number }[] = [];
  private multisample: Multisample | null = null;
  private readonly images = new Map<string, ImageTexture>();
  private readonly texts = new Map<string, TextTexture>();
  private readonly videos = new Map<HTMLVideoElement, VideoTexture>();
  private readonly comps = new Map<string, CompTexture>();
  private supported = new WeakMap<TimelineComposition, string | true>();
  private sources: GpuPreviewSources | null = null;
  private epoch = 0;
  private tick = 0;
  private loadingImages = 0;

  /** WebGL2 が使えないか、CPU で模擬されている（DOM 描画より遅くなる）環境では null。 */
  static create(allowSoftware = false): GpuPreviewRenderer | null {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false });
    if (!gl || (!allowSoftware && isSoftwareGl(gl))) return null;
    try {
      return new GpuPreviewRenderer(canvas, gl);
    } catch {
      return null;
    }
  }

  private constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
    this.canvas = canvas;
    canvas.dataset["testid"] = "gpu-preview";
    canvas.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none";
    this.gl = gl;
    this.quad = new Shader(gl, QUAD_VERTEX, QUAD_FRAGMENT);
    this.mesh = new Shader(gl, MESH_VERTEX, MESH_FRAGMENT);
    this.copy = new Shader(gl, FULLSCREEN_VERTEX, COPY_FRAGMENT);
    this.blend = new Shader(gl, FULLSCREEN_VERTEX, BLEND_FRAGMENT);
    this.emptyVao = gl.createVertexArray();
    this.meshVao = gl.createVertexArray();
    this.filters = new GpuFilterRunner(gl, (vs, fs) => linkProgram(gl, vs, fs), FULL_RES_BLUR_SIGMA);
    this.samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES) as number);
    const a = this.acquire(8, 8);
    const b = this.acquire(8, 8);
    for (const op of WARM_UP_OPS()) this.filters.run([op], a, b.fbo);
    this.release(a);
    this.release(b);
  }

  get lost(): boolean {
    return this.gl.isContextLost();
  }

  /** 素材や設定が変わったときに呼ぶ。画像はここで読み込み始め、終わるまで `canRender` が false になる。 */
  setSources(sources: GpuPreviewSources): void {
    this.sources = sources;
    this.epoch++;
    // 子 comp の編集では親 comp の参照が変わらないので、調べ直す。
    this.supported = new WeakMap();
    for (const t of this.texts.values()) this.gl.deleteTexture(t.tex);
    this.texts.clear();
  }

  /** この comp を描けるか。画像の読み込み中も false。 */
  canRender(comp: TimelineComposition): boolean {
    if (!this.sources || this.lost) return false;
    const { comps, images } = this.sources;
    let known = this.supported.get(comp);
    if (known === undefined) {
      known = gpuPreviewUnsupportedReason(
        comp,
        (id) => comps.get(id),
        (assetId) => images.getAlphaVideoUrl(assetId) !== null || images.getPackedAlphaLayout(assetId) !== null,
      ) ?? true;
      this.supported.set(comp, known);
    }
    if (known !== true) return false;
    this.loadImages(comp);
    return this.loadingImages === 0;
  }

  /** `canRender` が false のときの理由（開発用）。 */
  unsupportedReason(comp: TimelineComposition): string | null {
    const known = this.supported.get(comp);
    return typeof known === "string" ? known : null;
  }

  /** `scale` = comp の 1px を何 px で描くか。画面に出る大きさまで下げると、見た目を変えずに画素数を減らせる。 */
  render(comp: TimelineComposition, scene: ResolvedScene, frame: number, scale: number): void {
    const { gl, canvas } = this;
    this.tick++;
    const ctx: CompContext = { path: [], frame, fps: comp.fps, depth: 0, scale: Math.min(1, scale) };
    const only = this.soleComp(comp, scene, ctx);
    const target = only ?? this.drawComp(scene, comp.background, ctx);
    if (canvas.width !== target.w) canvas.width = target.w;
    if (canvas.height !== target.h) canvas.height = target.h;
    this.fullscreen(this.copy, target.tex, null, target.w, target.h);
    if (!only) this.release(target);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.evict();
  }

  dispose(): void {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.canvas.remove();
  }

  /** 同じ大きさの子 comp を等倍で置いただけの comp なら、子の絵をそのまま使う（全面の転写を省く）。 */
  private soleComp(comp: TimelineComposition, scene: ResolvedScene, ctx: CompContext): Target | null {
    const drawn = scene.objects.filter((o) => !o.isNull && o.opacity > 0 && !o.components.every((c) => c.type === "audio" || c.type === "camera"));
    const obj = drawn[0];
    const c = obj?.components[0];
    if (drawn.length !== 1 || !obj || !c || c.type !== "comp" || obj.components.length !== 1 || obj.isAdjustment) return null;
    if (obj.opacity < 1 || obj.blendMode !== "normal" || (obj.threeD && scene.camera) || (obj.effects ?? []).some((e) => e.enabled)) return null;
    if (!isIdentity(obj.worldTransform)) return null;
    const child = this.sources?.comps.get(String(c.props["compId"]));
    if (!child || child.width !== comp.width || child.height !== comp.height) return null;
    if (comp.background && (child.background?.a ?? 0) < 1) return null;
    return this.childComp(c, 0, obj, ctx, child);
  }

  // ── comp ────────────────────────────────────────────────────────────────

  private drawComp(scene: ResolvedScene, background: RGBA | undefined, ctx: CompContext): Target {
    // 子 comp は先に全部描く。MSAA の描画先を 1 枚で使い回すため。
    const items = new Map<ResolvedObject, Item[]>();
    const cameraPre = scene.camera
      ? multiply(
          translation(scene.width / 2, scene.height / 2, scene.height / 2 / Math.tan((scene.camera.fov * Math.PI) / 360)),
          scene.camera.viewMatrix,
        )
      : null;
    const projections = {
      flat: compPixelProjection(scene.width, scene.height, null, null),
      camera: compPixelProjection(scene.width, scene.height, cameraPre, scene.camera?.fov ?? null),
    };
    for (const obj of scene.objects) {
      if (obj.isNull || obj.isAdjustment || obj.opacity <= 0) continue;
      const list: Item[] = [];
      obj.components.forEach((c, i) => {
        const item = this.item(c, i, obj, scene, cameraPre, ctx);
        if (item) list.push(item);
      });
      if (list.length > 0) items.set(obj, list);
    }

    const canvas: Canvas = {
      w: Math.max(1, Math.round(scene.width * ctx.scale)),
      h: Math.max(1, Math.round(scene.height * ctx.scale)),
      scale: ctx.scale,
      target: this.acquire(Math.max(1, Math.round(scene.width * ctx.scale)), Math.max(1, Math.round(scene.height * ctx.scale))),
      meshArea: null,
      onMultisample: false,
      depthGroup: null,
    };
    canvas.meshArea = meshArea([...items.values()].flat(), canvas.w, canvas.h);
    this.clear(canvas.target.fbo, background);

    const depthGroups = scene.objects.some((o) => o.components.some((c) => c.props["geomShareCanvas"] === true))
      ? resolveGeom3DCanvasHosts(scene.objects.map((o) => toGeom3DLayerInfo(o)))
      : null;

    for (const obj of scene.objects) {
      if (obj.isAdjustment) {
        if (!obj.isNull && obj.opacity > 0) this.adjust(canvas, obj, projections.flat);
        continue;
      }
      const list = items.get(obj);
      if (!list) continue;
      const projection = obj.threeD === true ? projections.camera : projections.flat;
      this.drawObject(canvas, obj, list, multiply(projection, obj.worldTransform), depthGroups?.get(obj.id) ?? obj.id);
    }
    this.toTexture(canvas);
    return canvas.target;
  }

  private childComp(c: ResolvedComponent, index: number, obj: ResolvedObject, ctx: CompContext, comp: TimelineComposition): Target | null {
    if (!isCompNestDepthAllowed(ctx.depth + 1)) return null;
    const scale = rasterScale(ctx.scale * zoomOf(obj.worldTransform));
    const num = (key: string, fallback: number): number => {
      const v = c.props[key];
      return typeof v === "number" ? v : fallback;
    };
    const frame = compChildFrame(
      ctx.frame, num("_inPoint", 0), num("trimStart", 0), comp.duration, num("_parentFps", ctx.fps), comp.fps,
    );
    const path: LayerPath = [...ctx.path, [obj.id, index]];
    const key = path.map((p) => p.join(":")).join("/");
    const cached = this.comps.get(key);
    if (cached && cached.comp === comp && cached.frame === frame && cached.scale === scale && cached.epoch === this.epoch && !this.hasVideo(comp, ctx.depth + 1)) {
      cached.usedAt = this.tick;
      return cached.target;
    }
    const scene = resolve(comp, frame, { expressions: this.sources?.evaluators.get(comp.id) });
    const target = this.drawComp(scene, comp.background, { path, frame, fps: comp.fps, depth: ctx.depth + 1, scale });
    if (cached) this.release(cached.target);
    this.comps.set(key, { target, comp, frame, scale, epoch: this.epoch, usedAt: this.tick });
    return target;
  }

  private readonly videoComps = new WeakMap<TimelineComposition, boolean>();
  private hasVideo(comp: TimelineComposition, depth: number): boolean {
    const known = this.videoComps.get(comp);
    if (known !== undefined) return known;
    const has = isCompNestDepthAllowed(depth) && comp.objects.some((o) => o.enabled && o.components.some((c) => {
      if (c.type === "video") return true;
      const child = c.type === "comp" ? this.sources?.comps.get(String(c.props["compId"])) : undefined;
      return child !== undefined && this.hasVideo(child, depth + 1);
    }));
    this.videoComps.set(comp, has);
    return has;
  }

  // ── layer ───────────────────────────────────────────────────────────────

  private item(
    c: ResolvedComponent, index: number, obj: ResolvedObject, scene: ResolvedScene, cameraPre: Mat4 | null, ctx: CompContext,
  ): Item | null {
    switch (c.type) {
      case "solid": {
        const size = c.props["size"] as { x: number; y: number } | undefined;
        const color = (c.props["color"] as RGBA | undefined) ?? { r: 0.533, g: 0.533, b: 0.533, a: 1 };
        return {
          kind: "quad", tex: null, uv: FULL_UV,
          rect: { x: 0, y: 0, w: size?.x ?? scene.width, h: size?.y ?? scene.height },
          color: [color.r * color.a, color.g * color.a, color.b * color.a, color.a],
        };
      }
      case "image": {
        const assetId = String(c.props["asset"] ?? "");
        const image = this.images.get(assetId);
        return image ? this.fitted(image, assetId, c, true) : null;
      }
      case "video": {
        const video = this.sources?.videoAt([...ctx.path, [obj.id, index]]);
        const texture = video ? this.videoTexture(video) : null;
        return texture ? this.fitted(texture, String(c.props["asset"] ?? ""), c, false) : null;
      }
      case "comp": {
        const comp = this.sources?.comps.get(String(c.props["compId"]));
        const child = comp && this.childComp(c, index, obj, ctx, comp);
        return comp && child ? {
          kind: "quad", tex: child.tex, uv: FLIPPED_UV, color: OPAQUE,
          rect: { x: 0, y: 0, w: comp.width, h: comp.height },
        } : null;
      }
      case "text":
        return this.text(c, obj, scene, cameraPre, ctx.scale);
      default:
        return null;
    }
  }

  private fitted(texture: Texture, assetId: string, c: ResolvedComponent, mipmap: boolean): QuadItem | null {
    const box = this.sources?.images.getSize(assetId) ?? { width: texture.w, height: texture.h };
    const fit = c.props["fit"];
    const r = videoDrawRect(texture.w, texture.h, box.width, box.height, fit === "cover" || fit === "fill" ? fit : "contain" satisfies VideoFit);
    return r && {
      kind: "quad", tex: texture.tex, color: OPAQUE, mipmap,
      rect: { x: r.dx, y: r.dy, w: r.dw, h: r.dh },
      uv: [r.sx / texture.w, r.sy / texture.h, r.sw / texture.w, r.sh / texture.h],
    };
  }

  private text(c: ResolvedComponent, obj: ResolvedObject, scene: ResolvedScene, cameraPre: Mat4 | null, drawScale: number): Item | null {
    const { props } = c;
    const family = typeof props["font"] === "string" ? props["font"] : "sans-serif";
    const weight = typeof props["weight"] === "number" ? props["weight"] : 400;
    const font = this.sources?.fonts.getFont(family, weight) ?? null;
    const geom = parseGeom3DParams(props);
    const prepared = geom.enabled ? prepareGeom3DText(props, font, geom) : null;
    if (prepared) {
      return {
        kind: "mesh",
        draw: geom3DTextDraw(prepared, props, geom, {
          cameraPre: obj.threeD === true ? cameraPre : null,
          fov: obj.threeD === true ? scene.camera?.fov ?? null : null,
          world: obj.worldTransform,
          compW: scene.width,
          compH: scene.height,
        }),
      };
    }

    // 画面に出る 2 倍の細かさで画像化する（Canvas は字の高さを整数 px に揃えるので、等倍だと最大 0.5px ずれる）。
    // 段階を荒くして、拡大の途中で毎回作り直さないようにする。
    const zoom = drawScale * zoomOf(obj.worldTransform);
    const scale = Math.min(MAX_TEXT_SCALE, 2 ** Math.max(1, Math.ceil(Math.log2(Math.max(zoom, 1e-3)) + 0.99)));
    const precise = this.sources?.textQuality === "precise";
    const key = [scale, props["text"], family, weight, props["size"], props["italic"], props["align"], props["tracking"], props["leading"],
      props["boxWidth"], props["boxHeight"], props["strokeWidth"], JSON.stringify(props["color"]), JSON.stringify(props["strokeColor"])].join("|");
    let t = this.texts.get(key);
    if (!t) {
      const raster = rasterizeText(props, font, precise, scale);
      if (!raster) return null;
      const tex = this.upload(raster.canvas, null);
      this.gl.generateMipmap(this.gl.TEXTURE_2D);
      t = {
        tex, w: raster.canvas.width, h: raster.canvas.height, usedAt: 0,
        rect: { x: raster.x, y: raster.y, w: raster.w, h: raster.h }, boxW: raster.boxW, boxH: raster.boxH,
      };
      this.texts.set(key, t);
      this.textBoxes.set(tex, t);
    }
    t.usedAt = this.tick;
    return { kind: "quad", tex: t.tex, rect: t.rect, uv: FULL_UV, color: OPAQUE, mipmap: true };
  }
  private readonly textBoxes = new WeakMap<WebGLTexture, TextTexture>();

  private drawObject(canvas: Canvas, obj: ResolvedObject, items: readonly Item[], mvp: Mat4, depthGroup: string): void {
    const hasMesh = items.some((i) => i.kind === "mesh");
    const simpleBlend = obj.blendMode === "normal" || obj.blendMode === "screen";
    const effects = (obj.effects ?? []).filter((e) => e.enabled);
    const region = this.effectRegion(items, canvas, hasMesh);
    const ops = effects.length > 0 ? gpuPreviewFilterOps(effects, region.w, region.h) ?? [] : [];

    let layer: Target | null = null;
    let layerItem = items;
    let layerMvp = mvp;
    if (ops.length > 0) {
      // 3D 文字の effect は画面の座標、それ以外は変形する前の local 座標で掛かる（DOM 版と同じ）。
      const bounded = ops.some((op) => op.kind === "mosaic" || op.kind === "displace");
      const pad = bounded || hasMesh ? 0 : gpuFilterPadding(ops);
      const r = bounded || hasMesh ? region : this.itemsBounds(items, pad);
      // 小さいレイヤーの mosaic や変位は、等倍で掛けて格子を DOM 版と揃える。
      const k = hasMesh ? canvas.scale
        : bounded && r.w * r.h <= FULL_RES_EFFECT_PX ? 1
        : rasterScale(canvas.scale * zoomOf(obj.worldTransform));
      layer = this.layer(items, r, k, hasMesh ? mvp : localProjection(r), hasMesh);
      const filtered = this.acquire(layer.w, layer.h);
      this.filters.run(scaleFilterOps(ops, k), layer, filtered.fbo);
      this.release(layer);
      layer = filtered;
      layerItem = [{ kind: "quad", tex: layer.tex, rect: r, uv: FLIPPED_UV, color: OPAQUE }];
      if (hasMesh) layerMvp = localProjection(r);
    }

    if (!simpleBlend || (layerItem.length > 1 && (obj.opacity < 1 || obj.blendMode !== "normal"))) {
      const full = compRect(canvas);
      const flat = this.layer(layerItem, full, canvas.scale, layerMvp, hasMesh);
      if (layer) this.release(layer);
      layer = flat;
      if (!simpleBlend) {
        this.blendLayer(canvas, flat, obj.blendMode, obj.opacity);
        this.release(flat);
        return;
      }
      layerItem = [{ kind: "quad", tex: flat.tex, rect: full, uv: FLIPPED_UV, color: OPAQUE }];
      layerMvp = localProjection(full);
    }
    for (const item of layerItem) this.drawItem(canvas, item, layerMvp, obj.opacity, obj.blendMode === "screen", depthGroup);
    if (layer) this.release(layer);
  }

  /** mosaic や変位が基準にする範囲。DOM 版の filter region（レイヤーの div の寸法）と揃える。 */
  private effectRegion(items: readonly Item[], canvas: Canvas, hasMesh: boolean): Rect {
    const first = items[0];
    const text = !hasMesh && first?.kind === "quad" && first.tex && this.sources?.textQuality === "draft"
      ? this.textBoxes.get(first.tex) : undefined;
    return { x: 0, y: 0, w: Math.max(1, Math.round(text?.boxW ?? canvas.w / canvas.scale)), h: Math.max(1, Math.round(text?.boxH ?? canvas.h / canvas.scale)) };
  }

  private itemsBounds(items: readonly Item[], pad: number): Rect {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const item of items) {
      if (item.kind !== "quad") continue;
      x0 = Math.min(x0, item.rect.x);
      y0 = Math.min(y0, item.rect.y);
      x1 = Math.max(x1, item.rect.x + item.rect.w);
      y1 = Math.max(y1, item.rect.y + item.rect.h);
    }
    const x = Math.floor(x0) - pad;
    const y = Math.floor(y0) - pad;
    return { x, y, w: Math.max(1, Math.ceil(x1) + pad - x), h: Math.max(1, Math.ceil(y1) + pad - y) };
  }

  /** items を透明な 1 枚に描く。 */
  private layer(items: readonly Item[], r: Rect, scale: number, mvp: Mat4, hasMesh: boolean): Target {
    const w = Math.max(1, Math.round(r.w * scale));
    const h = Math.max(1, Math.round(r.h * scale));
    const canvas: Canvas = { w, h, scale, target: this.acquire(w, h), meshArea: meshArea(items, w, h), onMultisample: false, depthGroup: null };
    this.clear(canvas.target.fbo, undefined);
    for (const item of items) this.drawItem(canvas, item, mvp, 1, false, hasMesh ? "layer" : "");
    this.toTexture(canvas);
    return canvas.target;
  }

  /** 調整レイヤー: ここまでの絵に effect を掛けて置き換える。 */
  private adjust(canvas: Canvas, obj: ResolvedObject, projection: Mat4): void {
    const ops = gpuPreviewFilterOps(obj.effects ?? [], compRect(canvas).w, compRect(canvas).h) ?? [];
    if (ops.length === 0) return;
    this.toTexture(canvas);
    const out = this.acquire(canvas.w, canvas.h);
    this.filters.run(scaleFilterOps(ops, canvas.scale), canvas.target, out.fbo);
    if (obj.opacity >= 1 && isIdentity(obj.worldTransform)) {
      this.release(canvas.target);
      canvas.target = out;
      return;
    }
    const { gl } = this;
    this.useQuad(canvas.target.fbo, canvas.w, canvas.h);
    gl.enable(gl.BLEND);
    gl.blendColor(0, 0, 0, Math.min(1, obj.opacity));
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    // 効く範囲はレイヤーの矩形、読む位置は画面のまま。矩形でくり抜いてから全面を重ねる。
    const full = compRect(canvas);
    this.withClip(multiply(projection, obj.worldTransform), full, canvas, () => {
      this.quadUniforms({ kind: "quad", tex: out.tex, rect: full, uv: FLIPPED_UV, color: OPAQUE }, localProjection(full), 1, canvas, false);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    });
    gl.disable(gl.BLEND);
    this.release(out);
  }

  /** 変形した矩形の外接範囲だけに描く（調整レイヤーが回転していることはまず無いので、外接で足りる）。 */
  private withClip(mvp: Mat4, r: Rect, canvas: Canvas, draw: () => void): void {
    const { gl } = this;
    const xs: number[] = [], ys: number[] = [];
    for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]] as const) {
      const w = mvp[3] * x + mvp[7] * y + mvp[15] || 1;
      xs.push(((mvp[0] * x + mvp[4] * y + mvp[12]) / w * 0.5 + 0.5) * canvas.w);
      ys.push(((mvp[1] * x + mvp[5] * y + mvp[13]) / w * 0.5 + 0.5) * canvas.h);
    }
    const x = Math.round(Math.min(...xs)), y = Math.round(Math.min(...ys));
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, y, Math.max(0, Math.round(Math.max(...xs)) - x), Math.max(0, Math.round(Math.max(...ys)) - y));
    draw();
    gl.disable(gl.SCISSOR_TEST);
  }

  private blendLayer(canvas: Canvas, layer: Target, mode: ResolvedObject["blendMode"], opacity: number): void {
    this.toTexture(canvas);
    const out = this.acquire(canvas.w, canvas.h);
    this.fullscreen(this.blend, layer.tex, out.fbo, canvas.w, canvas.h, canvas.target.tex, (s) => {
      this.gl.uniform1f(s.loc("uOpacity"), opacity);
      this.gl.uniform1i(s.loc("uMode"), blendModeToGpuId(mode));
    });
    this.release(canvas.target);
    canvas.target = out;
  }

  // ── draw ────────────────────────────────────────────────────────────────

  private drawItem(canvas: Canvas, item: Item, mvp: Mat4, opacity: number, screen: boolean, depthGroup: string): void {
    const { gl } = this;
    if (item.kind === "mesh") {
      this.drawMesh(canvas, item.draw, opacity, screen, depthGroup);
      return;
    }
    if (canvas.onMultisample && !quadInside(mvp, item.rect, canvas)) this.toTexture(canvas);
    this.useQuad(canvas.onMultisample ? this.multisample!.fbo : canvas.target.fbo, canvas.w, canvas.h);
    this.quadUniforms(item, mvp, opacity, canvas, !coversCanvas(mvp, item.rect, canvas));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, screen ? gl.ONE_MINUS_SRC_COLOR : gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);
  }

  private useQuad(fbo: WebGLFramebuffer, w: number, h: number): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.quad.program);
    gl.bindVertexArray(this.emptyVao);
  }

  private quadUniforms(item: QuadItem, mvp: Mat4, opacity: number, size: { w: number; h: number }, smooth: boolean): void {
    const { gl, quad } = this;
    const { rect, color } = item;
    const [gw, gh] = pixelSize(mvp, rect, size.w, size.h);
    gl.activeTexture(gl.TEXTURE0);
    // 使わなくても、描画先の texture が残っていると描画ごと拒否される。
    gl.bindTexture(gl.TEXTURE_2D, item.tex);
    if (item.tex) {
      if (!item.mipmap) {
        // 半分より小さく縮むときだけ縮小版を作る（線がちらつくのを防ぐ）。
        const shrinks = Math.min(gw / rect.w, gh / rect.h) < 0.5;
        if (shrinks) gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, shrinks ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      }
    }
    gl.uniform1i(quad.loc("uTex"), 0);
    gl.uniform1i(quad.loc("uTextured"), item.tex ? 1 : 0);
    gl.uniform1i(quad.loc("uSmooth"), smooth ? 1 : 0);
    gl.uniformMatrix4fv(quad.loc("uMvp"), false, mvp);
    gl.uniform4f(quad.loc("uRect"), rect.x, rect.y, rect.w, rect.h);
    gl.uniform2f(quad.loc("uGrow"), smooth ? 1 / Math.max(gw, 0.01) : 0, smooth ? 1 / Math.max(gh, 0.01) : 0);
    gl.uniform4f(quad.loc("uUv"), ...item.uv);
    gl.uniform4f(quad.loc("uColor"), color[0] * opacity, color[1] * opacity, color[2] * opacity, color[3] * opacity);
  }

  private drawMesh(canvas: Canvas, d: Geom3DDraw, opacity: number, screen: boolean, depthGroup: string): void {
    const bounds = geom3DDrawBounds([d], canvas.w, canvas.h);
    const { gl, mesh } = this;
    const buffers = bounds && this.meshes.getOrUpload(gl, d.mesh);
    if (!bounds || !buffers) return;
    this.toMultisample(canvas);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.multisample!.fbo);
    gl.viewport(0, 0, canvas.w, canvas.h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(bounds.x, canvas.h - bounds.y - bounds.h, bounds.w, bounds.h);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (canvas.depthGroup !== depthGroup) gl.clear(gl.DEPTH_BUFFER_BIT);
    canvas.depthGroup = depthGroup;

    gl.useProgram(mesh.program);
    gl.bindVertexArray(this.meshVao);
    this.attribute("aPosition", buffers.position);
    this.attribute("aNormal", buffers.normal);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.index);
    gl.uniformMatrix4fv(mesh.loc("uMVP"), false, d.mvp);
    gl.uniformMatrix4fv(mesh.loc("uNormalMatrix"), false, d.normalMatrix);
    gl.uniform3f(mesh.loc("uLightDirWorld"), ...d.lightDirWorld);
    gl.uniform1f(mesh.loc("uAmbient"), d.ambient);
    const a = d.baseColor[3];
    gl.uniform4f(mesh.loc("uBaseColor"), ...d.baseColor);
    gl.uniform1f(mesh.loc("uOpacity"), opacity);

    const draw = (): void => gl.drawElements(gl.TRIANGLES, buffers.indexCount, gl.UNSIGNED_INT, 0);
    if (opacity * a >= 1 && !screen) {
      draw();
    } else {
      // 文字の裏側が透けないよう、先に深度だけを描き、最前面だけを 1 画素 1 回重ねる（geom3dGl.ts と同じ）。
      gl.colorMask(false, false, false, false);
      draw();
      gl.colorMask(true, true, true, true);
      gl.clear(gl.STENCIL_BUFFER_BIT);
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.EQUAL, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      gl.depthFunc(gl.EQUAL);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, screen ? gl.ONE_MINUS_SRC_COLOR : gl.ONE_MINUS_SRC_ALPHA);
      draw();
      gl.disable(gl.BLEND);
      gl.disable(gl.STENCIL_TEST);
    }
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
  }

  private attribute(name: string, buffer: WebGLBuffer): void {
    const { gl } = this;
    const loc = gl.getAttribLocation(this.mesh.program, name);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
  }

  private toMultisample(canvas: Canvas): void {
    const area = canvas.meshArea;
    if (canvas.onMultisample || !area) return;
    const { gl } = this;
    const ms = this.ensureMultisample(canvas.w, canvas.h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(area.x, area.y, area.w, area.h);
    this.fullscreen(this.copy, canvas.target.tex, ms.fbo, canvas.w, canvas.h);
    gl.disable(gl.SCISSOR_TEST);
    canvas.onMultisample = true;
    canvas.depthGroup = null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, ms.fbo);
  }

  private toTexture(canvas: Canvas): void {
    const area = canvas.meshArea;
    if (!canvas.onMultisample || !area) return;
    const { gl } = this;
    const x1 = area.x + area.w;
    const y1 = area.y + area.h;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.multisample!.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, canvas.target.fbo);
    gl.blitFramebuffer(area.x, area.y, x1, y1, area.x, area.y, x1, y1, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.multisample!.fbo);
    gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_STENCIL_ATTACHMENT]);
    canvas.onMultisample = false;
  }

  private ensureMultisample(w: number, h: number): Multisample {
    const { gl } = this;
    let ms = this.multisample;
    if (ms && ms.w === w && ms.h === h) return ms;
    if (!ms) {
      ms = { fbo: gl.createFramebuffer()!, color: gl.createRenderbuffer()!, depth: gl.createRenderbuffer()!, w, h };
      this.multisample = ms;
    }
    ms.w = w;
    ms.h = h;
    gl.bindFramebuffer(gl.FRAMEBUFFER, ms.fbo);
    gl.bindRenderbuffer(gl.RENDERBUFFER, ms.color);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, gl.RGBA8, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, ms.color);
    gl.bindRenderbuffer(gl.RENDERBUFFER, ms.depth);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, this.samples, gl.DEPTH24_STENCIL8, w, h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, ms.depth);
    return ms;
  }

  private fullscreen(
    shader: Shader, src: WebGLTexture, out: WebGLFramebuffer | null, w: number, h: number,
    backdrop: WebGLTexture | null = null, uniforms?: (s: Shader) => void,
  ): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, out);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(shader.program);
    gl.bindVertexArray(this.emptyVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src);
    gl.uniform1i(shader.loc("uSrc"), 0);
    if (backdrop) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, backdrop);
      gl.uniform1i(shader.loc("uBackdrop"), 1);
    }
    uniforms?.(shader);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private clear(fbo: WebGLFramebuffer, color: RGBA | undefined): void {
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    if (color) gl.clearColor(color.r * color.a, color.g * color.a, color.b * color.a, color.a);
    else gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  // ── texture ─────────────────────────────────────────────────────────────

  private acquire(w: number, h: number): Target {
    const i = this.freeTargets.findIndex(({ target }) => target.w === w && target.h === h);
    if (i >= 0) return this.freeTargets.splice(i, 1)[0]!.target;
    const { gl } = this;
    const tex = this.newTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error("createFramebuffer failed");
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  }

  private release(target: Target): void {
    this.freeTargets.push({ target, usedAt: this.tick });
  }

  private newTexture(): WebGLTexture {
    const { gl } = this;
    const tex = gl.createTexture();
    if (!tex) throw new Error("createTexture failed");
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  /** 転送後は、その texture が bind されたままになる。 */
  private upload(source: TexImageSource, into: WebGLTexture | null): WebGLTexture {
    const { gl } = this;
    const tex = into ?? this.newTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    if (!into && !(source instanceof HTMLVideoElement)) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    }
    return tex;
  }

  /** 新しいコマが来ていれば転送する。まだ 1 コマも無ければ null、途切れたときは前のコマを出し続ける。 */
  private videoTexture(video: HTMLVideoElement): VideoTexture | null {
    const known = this.videos.get(video);
    if (known) known.usedAt = this.tick;
    if (video.readyState < 2 || video.videoWidth === 0) return known ?? null;
    const stamp = `${video.currentSrc}|${getPresentedMediaTimeSec(video) ?? video.currentTime}`;
    if (known?.stamp === stamp) return known;
    const tex = this.upload(video, known?.tex ?? null);
    const next = { tex, w: video.videoWidth, h: video.videoHeight, stamp, usedAt: this.tick };
    this.videos.set(video, next);
    return next;
  }

  private loadImages(root: TimelineComposition): void {
    const sources = this.sources;
    if (!sources) return;
    const seen = new Set<string>();
    const visit = (comp: TimelineComposition | undefined): void => {
      if (!comp || seen.has(comp.id)) return;
      seen.add(comp.id);
      for (const obj of comp.objects) {
        if (!obj.enabled) continue;
        for (const c of obj.components) {
          if (c.type === "comp") visit(sources.comps.get(String(c.props["compId"])));
          else if (c.type === "image") this.loadImage(String(c.props["asset"] ?? ""), sources.images);
        }
      }
    };
    visit(root);
  }

  private readonly imageRequests = new Map<string, string>();
  private loadImage(assetId: string, cache: ImageAssetCache): void {
    const url = cache.getUrl(assetId);
    if (!url || this.imageRequests.get(assetId) === url) return;
    this.imageRequests.set(assetId, url);
    this.loadingImages++;
    const img = new Image();
    img.src = url;
    void img.decode().then(() => {
      if (this.lost || this.imageRequests.get(assetId) !== url) return;
      const old = this.images.get(assetId);
      const tex = this.upload(img, null);
      this.gl.generateMipmap(this.gl.TEXTURE_2D);
      if (old) this.gl.deleteTexture(old.tex);
      this.images.set(assetId, { tex, w: img.naturalWidth, h: img.naturalHeight, url });
      this.epoch++;
    }).catch(() => { /* 壊れた画像は DOM 版と同じく何も出さない */ }).finally(() => { this.loadingImages--; });
  }

  private evict(): void {
    const { gl } = this;
    const old = this.tick - KEEP_FRAMES;
    for (const [key, c] of this.comps) {
      // 今のフレームに出ていない comp の描画先は、すぐ他の用途に回す。
      if (c.usedAt === this.tick) continue;
      this.release(c.target);
      this.comps.delete(key);
    }
    this.freeTargets = this.freeTargets.filter(({ target, usedAt }) => {
      if (usedAt >= old) return true;
      gl.deleteFramebuffer(target.fbo);
      gl.deleteTexture(target.tex);
      return false;
    });
    for (const [video, t] of this.videos) {
      if (t.usedAt >= old) continue;
      gl.deleteTexture(t.tex);
      this.videos.delete(video);
    }
    if (this.texts.size <= MAX_TEXT_TEXTURES) return;
    for (const [key, t] of this.texts) {
      if (t.usedAt >= old) continue;
      gl.deleteTexture(t.tex);
      this.texts.delete(key);
    }
  }
}

const IDENTITY = identity();
function isIdentity(m: Mat4): boolean {
  return m.every((v, i) => Math.abs(v - IDENTITY[i]!) < 1e-6);
}

function meshArea(items: readonly Item[], w: number, h: number): Box | null {
  const b = geom3DDrawBounds(items.flatMap((i) => (i.kind === "mesh" ? [i.draw] : [])), w, h);
  return b && { x: b.x, y: h - b.y - b.h, w: b.w, h: b.h };
}

/** 回転していない矩形が描画先を覆いきっているか。縁が見えないので、滑らかにする計算を省ける。 */
function coversCanvas(m: Mat4, r: Rect, canvas: Canvas): boolean {
  if (m[3] !== 0 || m[7] !== 0 || Math.abs(m[1]) > 1e-9 || Math.abs(m[4]) > 1e-9) return false;
  const xs = [m[0] * r.x + m[12], m[0] * (r.x + r.w) + m[12]].map((v) => v / m[15]);
  const ys = [m[5] * r.y + m[13], m[5] * (r.y + r.h) + m[13]].map((v) => v / m[15]);
  const ex = 1 - 0.1 / canvas.w;
  const ey = 1 - 0.1 / canvas.h;
  return Math.min(...xs) <= -ex && Math.max(...xs) >= ex && Math.min(...ys) <= -ey && Math.max(...ys) >= ey;
}

/** 矩形を縁の滑らか込みで描いても、MSAA 側に写してある範囲から出ないか。 */
function quadInside(m: Mat4, r: Rect, canvas: Canvas): boolean {
  const area = canvas.meshArea;
  return area !== null && [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]].every(([x, y]) => {
    const d = m[3] * x! + m[7] * y! + m[15];
    if (d < 1e-3) return false;
    const px = ((m[0] * x! + m[4] * y! + m[12]) / d * 0.5 + 0.5) * canvas.w;
    const py = ((m[1] * x! + m[5] * y! + m[13]) / d * 0.5 + 0.5) * canvas.h;
    return px - 2 >= area.x && py - 2 >= area.y && px + 2 <= area.x + area.w && py + 2 <= area.y + area.h;
  });
}

/** 途中で作る画像の縮尺。動くたびに作り直さないよう、1/8 刻みに切り上げる。 */
function rasterScale(scale: number): number {
  return Math.min(1, Math.max(1, Math.ceil(scale * 8 - 1e-6)) / 8);
}

function zoomOf(m: Mat4): number {
  return Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]));
}

function compRect(canvas: Canvas): Rect {
  return { x: 0, y: 0, w: Math.round(canvas.w / canvas.scale), h: Math.round(canvas.h / canvas.scale) };
}

/** 矩形 r の local 座標を、それをちょうど覆う描画先へ写す。 */
function localProjection(r: Rect): Mat4 {
  return [2 / r.w, 0, 0, 0, 0, -2 / r.h, 0, 0, 0, 0, 1, 0, -1 - (2 * r.x) / r.w, 1 + (2 * r.y) / r.h, 0, 1];
}

/** 矩形の辺が画面上で何 px になるか（遠近があるときは中央付近の値）。 */
function pixelSize(m: Mat4, r: Rect, w: number, h: number): [number, number] {
  const at = (x: number, y: number): [number, number] => {
    const d = Math.max(1e-3, m[3] * x + m[7] * y + m[15]);
    return [((m[0] * x + m[4] * y + m[12]) / d) * 0.5 * w, ((m[1] * x + m[5] * y + m[13]) / d) * 0.5 * h];
  };
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const [x0, y0] = at(r.x, cy), [x1, y1] = at(r.x + r.w, cy);
  const [x2, y2] = at(cx, r.y), [x3, y3] = at(cx, r.y + r.h);
  return [Math.hypot(x1 - x0, y1 - y0), Math.hypot(x3 - x2, y3 - y2)];
}
