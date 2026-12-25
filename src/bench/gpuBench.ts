// #78 — 実機 GPU ベンチ。`/?bench=gpu` で開くと編集画面の代わりにこれが動き、結果を JSON でコピーできる。
//
// GPU のないクラウドでは測れない「実機での速さ」と「見た目の差」を、開発環境なしで測ってもらうためのもの。
// 素材とプロジェクトはその場で作って MemoryFs に置くので、保存済みのユーザーのプロジェクトには触れない。
//
// URL 引数（省略可）: tests=quads,filters,video layers=8 frames=15 runs=2 formats=mp4（既定は 1〜2 分で終わる量）
//   quads   : 動く画像・単色の GPU 描画（PR #81）と WebGPU。省略時はこれだけ
//   filters : 調整レイヤーの filter の GPU 化（PR #83）
//   text    : 文字の GPU 描画（PR #84）
//   video   : 動画の目的フレームが提示済みなら待たない修正（PR #83）

import { createProject } from "../core/createProject";
import { newObjectId } from "../core/ids";
import { defaultTransform, staticProp, vec3 } from "../core/props";
import type { AnimatedProp, BlendMode, Component, ExportConfig, Project, SceneObject, TimelineComposition, Transform, Vec3 } from "../core/schema";
import { MemoryFs } from "../fs/MemoryFs";
import { registerBuiltinComponents } from "../runtime/builtinComponents";
import { registerBuiltinEffects } from "../runtime/builtinEffects";
import { createCompFrameCaptureContext } from "../runtime/compFrameCapture";
import { releaseWebGl2RetainedSources } from "../runtime/compositor/WebGL2Compositor";
import {
  ensureWebGpuCompositor, getWebGpuCompositorStats, releaseWebGpuRetainedSources, resetWebGpuCompositorStats,
} from "../runtime/compositor/WebGpuCompositor";
import { imageQuad, solidQuad } from "../runtime/compositor/gpuQuad";
import { exportComposition } from "../runtime/exporter";
import { compositeExportFrame } from "../runtime/exportComposite";
import { resolve } from "../runtime/resolve";
import { readBenchParams, type BenchParams, type BenchTest } from "./benchParams";
import { diffPixels, isUnstable, maxBoxDiff, median, type PixelDiff } from "./benchStats";

interface Mode {
  id: string;
  label: string;
  quads: boolean | "unrotated";
  webgpu: boolean;
  /** 1 = 毎フレーム完了を待つ。undefined = 既定（先行あり）。 */
  inFlight?: number;
  /** false = 調整レイヤーの filter を今までの Canvas2D 経路で掛ける。 */
  filters?: false;
  /** false = 文字を今まで通り毎フレーム写し取る。 */
  text?: false;
  /** true = 動画の提示待ちを修正前の動作に戻す。 */
  oldVideoWait?: true;
}

const OLD: Mode = { id: "webgl2-old", label: "WebGL2・今まで", quads: false, webgpu: false };
const COMPOSITE_MODES: Mode[] = [
  OLD,
  { id: "webgl2-new", label: "WebGL2・新", quads: true, webgpu: false },
  { id: "webgpu-old", label: "WebGPU・今まで", quads: false, webgpu: true },
  { id: "webgpu-new", label: "WebGPU・新", quads: true, webgpu: true },
];
const EXPORT_MODES: Mode[] = [
  OLD,
  { id: "webgl2-new", label: "WebGL2・新", quads: true, webgpu: false },
  { id: "webgpu-wait", label: "WebGPU・新（毎フレーム待つ）", quads: true, webgpu: true, inFlight: 1 },
  { id: "webgpu-inflight", label: "WebGPU・新（待たない）", quads: true, webgpu: true },
];

const NOW: Mode = { id: "new", label: "新", quads: true, webgpu: false };

type Flags = {
  __mafterGpuText?: boolean;
  __mafterGpuTextLayers?: number;
  __mafterGpuTextRasters?: number;
  __mafterGpuFilters?: boolean;
  __mafterGpuFilterPasses?: number;
  __mafterGpuQuads?: boolean | "unrotated";
  __mafterWebGpuCompositor?: boolean;
  __mafterWebGpuFramesInFlight?: number;
  __mafterGpuQuadLayers?: number;
  __mafterGpuCompositorFrames?: number;
};
const flags = globalThis as Flags;

let oldVideoWait = false;
/** 捨てた通知の数。0 なら修正前の動作を再現できていない。 */
let droppedVideoCallbacks = 0;
/**
 * 修正前の動画待ちを再現する。修正は「seek の直前に提示通知を登録する」ことなので、登録の直後に seek が
 * 始まった通知だけを捨てれば、seek 後に登録する修正前と同じ待ち方になる。
 */
function installOldVideoWait(): void {
  const proto = HTMLVideoElement.prototype;
  const original = proto.requestVideoFrameCallback;
  if (typeof original !== "function") return;
  proto.requestVideoFrameCallback = function (cb) {
    if (!oldVideoWait) return original.call(this, cb);
    queueMicrotask(() => { if (this.seeking) droppedVideoCallbacks++; else original.call(this, cb); });
    return 0;
  };
}

function applyMode(m: Mode): void {
  flags.__mafterGpuQuads = m.quads;
  flags.__mafterWebGpuCompositor = m.webgpu;
  flags.__mafterWebGpuFramesInFlight = m.inFlight;
  flags.__mafterGpuText = m.text;
  flags.__mafterGpuTextLayers = 0;
  flags.__mafterGpuTextRasters = 0;
  flags.__mafterGpuFilters = m.filters;
  oldVideoWait = m.oldVideoWait === true;
  droppedVideoCallbacks = 0;
  flags.__mafterGpuFilterPasses = 0;
  flags.__mafterGpuQuadLayers = 0;
  flags.__mafterGpuCompositorFrames = 0;
  resetWebGpuCompositorStats();
}

// ─── シーン ───────────────────────────────────────────────────────────────────

const DURATION = 120;

function tween(a: Vec3, b: Vec3): AnimatedProp<Vec3> {
  return { value: a, keyframes: [
    { frame: 0, value: a, easing: { type: "linear" } },
    { frame: 29, value: b, easing: { type: "linear" } },
  ] };
}

function layer(component: Component, z: number, transform: Partial<Transform>, blendMode?: BlendMode): SceneObject {
  return {
    id: newObjectId(), name: `L${z}`, parent: null, zOrder: z, enabled: true, inPoint: 0, outPoint: DURATION,
    transform: { ...defaultTransform(), ...transform }, opacity: staticProp(1), components: [component],
    ...(blendMode ? { blendMode } : {}),
  };
}

function paint(alpha: boolean): Promise<Uint8Array> {
  const [w, h] = alpha ? [320, 200] : [300, 180];
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const x = c.getContext("2d")!;
  const g = x.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#f36"); g.addColorStop(1, "#29c");
  x.fillStyle = g;
  if (alpha) { x.globalAlpha = 0.8; x.beginPath(); x.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, 7); x.fill(); x.globalAlpha = 1; }
  else x.fillRect(0, 0, w, h);
  x.fillStyle = "#fff"; x.font = `bold ${h / 3}px sans-serif`; x.fillText("Abc", w * 0.15, h * 0.6);
  return new Promise((ok, ng) => c.toBlob(
    (b) => (b ? b.arrayBuffer().then((a) => ok(new Uint8Array(a)), ng) : ng(new Error("PNG を作れません"))), "image/png"));
}

interface Scene { name: string; label: string; comp: TimelineComposition }

/** 1 つの比較。modes の先頭が基準（今までの方式）。 */
interface Suite {
  key: string;
  title: string;
  parity: { scenes: Scene[]; modes: Mode[]; frames: number[]; mask: "quads" | "border" | "text"; shown: string };
  /** 合成だけの時間を測るシーン。 */
  composite: { scenes: Scene[]; modes: Mode[] } | null;
  export: { scenes: Scene[]; modes: Mode[] };
  frames: number;
}

interface World { project: Project; fs: MemoryFs; png: Component; opaque: Component }

async function createWorld(): Promise<World> {
  const fs = new MemoryFs();
  const project = createProject({ name: "GPU bench" });
  const importImage = async (alpha: boolean): Promise<Component> => {
    const id = newObjectId();
    const path = `assets/${id}.png`;
    await fs.write(path, await paint(alpha));
    project.assets.push({ id, path, kind: "image", meta: { width: alpha ? 320 : 300, height: alpha ? 200 : 180, mime: "image/png" } });
    return { type: "image", props: { asset: id, fit: "contain" } };
  };
  return { project, fs, png: await importImage(true), opaque: await importImage(false) };
}

function addScene(w: World, name: string, label: string, objects: SceneObject[], width = 640, height = 360): Scene {
  const comp: TimelineComposition = {
    id: newObjectId(), name, kind: "timeline", width, height, fps: 30, duration: DURATION,
    background: { r: 0.12, g: 0.1, b: 0.16, a: 1 }, objects,
  };
  w.project.compositions.push(comp);
  return { name, label, comp };
}

function movingImages(w: World, layers: number): SceneObject[] {
  return Array.from({ length: layers }, (_, i) => {
    const at = vec3(300 + (i % 8) * 150, 250 + (i % 3) * 200);
    return layer(i % 2 ? w.opaque : w.png, i, {
      position: tween(at, vec3(at.x + 120, at.y + 80)),
      rotation: tween(vec3(0, 0, i * 20), vec3(0, 0, i * 20 + 40)),
      scale: staticProp(vec3(1.6, 1.6, 1)),
    });
  });
}

function quadSuite(w: World, params: BenchParams): Suite {
  const { png, opaque } = w;
  const solid = (r: number, g: number, b: number, a: number): Component =>
    ({ type: "solid", props: { color: staticProp({ r, g, b, a }), size: staticProp(vec3(260, 150)) } });
  const move = tween(vec3(260.3, 150.7), vec3(400.9, 210.2));
  const spin = { position: move, rotation: tween(vec3(0, 0, 7), vec3(0, 0, 64)) };
  const speed = addScene(w, "speed", `1080p・動く画像${params.layers}枚`, movingImages(w, params.layers), 1920, 1080);
  return {
    key: "quads", title: "動く画像・単色のGPU描画（PR #81）", frames: params.frames,
    parity: {
      frames: [0, 9, 19], mask: "quads", shown: "webgl2-new",
      modes: [...COMPOSITE_MODES, { id: "webgl2-unrotated", label: "WebGL2・回転だけ今まで", quads: "unrotated", webgpu: false }],
      scenes: [
        addScene(w, "solid-move", "単色・移動", [layer(solid(0.2, 0.8, 0.9, 1), 0, { position: move })]),
        addScene(w, "solid-spin", "単色・回転", [layer(solid(0.9, 0.4, 0.1, 0.6), 0, spin)]),
        addScene(w, "image-move", "画像・移動", [layer(png, 0, { position: move })]),
        addScene(w, "image-spin", "画像・回転", [layer(opaque, 0, spin)]),
        addScene(w, "mixed", "重ね・ブレンド", [
          layer(solid(0.6, 0.5, 0.3, 1), 0, { position: staticProp(vec3(320, 180)) }),
          layer(solid(0.9, 0.4, 0.1, 0.8), 1, spin, "multiply"),
          layer(png, 2, spin),
        ]),
      ],
    },
    composite: { scenes: [speed], modes: COMPOSITE_MODES },
    export: { scenes: [speed], modes: EXPORT_MODES },
  };
}

function adjustment(z: number, ...effects: [type: string, props: Record<string, unknown>][]): SceneObject {
  return {
    ...layer({ type: "solid", props: {} }, z, {}), components: [], isAdjustment: true,
    effects: effects.map(([type, props]) => ({ id: newObjectId(), type, enabled: true, props })),
  };
}

function filterSuite(w: World, params: BenchParams): Suite {
  const chroma: [string, Record<string, unknown>] = ["chromaSplit", { amount: 8, angle: 30, mode: "rgb" }];
  const gradient: [string, Record<string, unknown>] = ["gradientMap", { preset: "cyber", amount: 0.28, phase: 251 }];
  const mosaic: [string, Record<string, unknown>] = ["mosaicLite", { blockSize: 10 }];
  const blur = (blurriness: number): [string, Record<string, unknown>] => ["blur", { blurriness }];
  // 整数位置の静止画だけを背面にして、filter 以外の描き方の差を混ぜない。
  const still = (...adj: SceneObject[]) => [
    layer(w.opaque, 0, { position: staticProp(vec3(20, 20)), scale: staticProp(vec3(2, 2, 1)) }),
    layer(w.png, 1, { position: staticProp(vec3(330, 170)) }), ...adj,
  ];
  const parity = (name: string, label: string, ...adj: SceneObject[]) => addScene(w, name, label, still(...adj));
  const speed = (name: string, label: string, ...adj: SceneObject[]) =>
    addScene(w, name, label, [...movingImages(w, params.layers), ...adj], 1920, 1080);
  const modes: Mode[] = [{ ...NOW, id: "old", label: "今まで", filters: false }, NOW];
  const stacked = speed("stacked", "色ずれ＋色変換、モザイク、ぼかし6の3枚重ね",
    adjustment(100, chroma, gradient), adjustment(101, mosaic), adjustment(102, blur(6)));
  return {
    key: "filters", title: "調整レイヤーのGPU化（PR #83）", frames: Math.min(params.frames, 30),
    parity: {
      frames: [0], mask: "border", shown: "new", modes,
      scenes: [
        parity("chromaSplit", "色ずれ", adjustment(100, chroma)),
        parity("gradientMap", "色変換", adjustment(100, gradient)),
        parity("mosaicLite", "モザイク", adjustment(100, mosaic)),
        parity("blur6", "ぼかし 6", adjustment(100, blur(6))),
        parity("blur43", "ぼかし 43", adjustment(100, blur(43))),
        parity("stacked", "3枚重ね", adjustment(100, chroma, gradient), adjustment(101, mosaic), adjustment(102, blur(6))),
      ],
    },
    composite: {
      modes,
      scenes: [
        stacked,
        speed("blur43", "ぼかし 43", adjustment(100, blur(43))),
      ],
    },
    export: { scenes: [stacked], modes },
  };
}

async function videoSuite(w: World, params: BenchParams): Promise<Suite> {
  // 動画素材もこの場で書き出して作る（H.264。使えない環境では webm）。
  const make = addScene(w, "footage", "素材", movingImages(w, 8), 1920, 1080);
  applyMode(NOW);
  let made = await exportComposition(w.project, make.comp.id, w.fs, { range: [0, 60], fps: 30, scale: 2 / 3, format: "mp4", alpha: false }, () => {});
  if (made.format !== "mp4") {
    made = await exportComposition(w.project, make.comp.id, w.fs, { range: [0, 60], fps: 30, scale: 2 / 3, format: "webm", alpha: false }, () => {});
  }
  if (made.format === "png-seq") throw new Error(`動画素材を作れません: ${made.fallbackReason ?? ""}`);
  const id = newObjectId();
  const path = `assets/${id}.${made.format}`;
  await w.fs.write(path, new Uint8Array(await made.blob.arrayBuffer()));
  w.project.assets.push({ id, path, kind: "video", meta: {
    footageKind: "native", width: 1280, height: 720, duration: 2, mime: `video/${made.format}` } });
  const video: Component = { type: "video", props: { asset: id, fit: "contain", trimStart: 0, gain: staticProp(0) } };
  const scene = addScene(w, "video", `720p動画1本（${made.format === "mp4" ? "H.264" : "VP9"}）`, [layer(video, 0, {})], 1280, 720);
  const modes: Mode[] = [{ ...NOW, id: "old", label: "今まで", oldVideoWait: true }, NOW];
  return {
    key: "video", title: "動画の空待ち（PR #83）", frames: Math.min(params.frames, 20),
    parity: { scenes: [scene], modes, frames: [0, 1, 2, 3, 8, 14, 29, 30], mask: "border", shown: "new" },
    composite: null,
    export: { scenes: [scene], modes },
  };
}

function textSuite(w: World, params: BenchParams): Suite {
  const text = (value: string, z: number, transform: Partial<Transform>, props: Record<string, unknown> = {}, patch: Partial<SceneObject> = {}) => ({
    ...layer({ type: "text", props: {
      text: staticProp(value), size: staticProp(48), color: staticProp({ r: 1, g: 1, b: 1, a: 1 }),
      tracking: staticProp(0), leading: staticProp(0), boxWidth: staticProp(0), boxHeight: staticProp(0),
      strokeColor: staticProp({ r: 0.9, g: 0.2, b: 0.4, a: 1 }), strokeWidth: staticProp(0),
      font: "sans-serif", align: "left", weight: 400, italic: false, geomEnabled: false, ...props,
    } }, z, transform), ...patch,
  });
  const camera = (width: number, height: number): SceneObject => {
    const zoom = height / 2 / Math.tan((25 * Math.PI) / 180);
    return layer({ type: "camera", props: {
      cameraType: "two-node", pointOfInterest: staticProp(vec3(width / 2, height / 2, 0)), zoom: staticProp(zoom), filmSize: 36, near: 1, far: 10000,
    } }, 99, { position: staticProp(vec3(width / 2, height / 2, zoom)) });
  };
  const word = "Mafter 文字 gjQ";
  const move = { position: tween(vec3(100.3, 120.7), vec3(180.9, 180.2)) };
  const spin = { position: tween(vec3(200.3, 80.7), vec3(280.9, 100.2)), rotation: tween(vec3(0, 0, 7), vec3(0, 0, 50)) };
  const big = { size: staticProp(56) };
  // 画面いっぱいの文字。クラウドで悪化した実作品（pj17 Comp 8）と同じ大きさ・3D・カメラ・拡大の動き。
  const huge = () => [
    ...["T", "e", "x", "t"].map((ch, i) => text(ch, i, {
      position: staticProp(vec3([113.9, 518, 891.8, 1227.7][i]!, 14.9)),
      scale: tween(vec3(14.05, 14.33, 1), vec3(16.2, 16.5, 1)),
    }, {}, { threeD: true })),
    camera(1920, 1080),
  ];
  // 倍率が 2 のべき乗ちょうどの回転は、丸め誤差で画像化の倍率が揺れやすい（PR #84 で実測・修正済み）。
  const letters = (scale: number) => Array.from({ length: 40 }, (_, i) => {
    const at = vec3(120 + (i % 10) * 170, 150 + Math.floor(i / 10) * 220);
    return text("Expression文字"[i % 12]!, i, {
      position: tween(at, vec3(at.x + 40.5, at.y + 25.3)), rotation: tween(vec3(0, 0, i * 9), vec3(0, 0, i * 9 + 30)),
      scale: staticProp(vec3(scale, scale, 1)),
    });
  });
  const image = () => layer(w.opaque, 50, { position: tween(vec3(600, 300), vec3(700, 400)) });
  const mixed = addScene(w, "letters-image", "回転する文字40個＋画像", [...letters(1), image()], 1920, 1080);
  const mixed2 = addScene(w, "letters-image-2x", "回転する文字40個（2倍）＋画像", [...letters(2), image()], 1920, 1080);
  const hugeScene = addScene(w, "huge", "巨大な文字4個（3D・拡大中）", huge(), 1920, 1080);
  const modes: Mode[] = [{ ...NOW, id: "old", label: "今まで", text: false }, NOW];
  return {
    key: "text", title: "文字のGPU描画（PR #84）", frames: Math.min(params.frames, 30),
    parity: {
      frames: [6, 8, 19], mask: "text", shown: "new", modes,
      scenes: [
        addScene(w, "still", "動かない文字", [text(word, 0, { position: staticProp(vec3(100, 130)) }, big)]),
        addScene(w, "move", "移動", [text(word, 0, move, big)]),
        addScene(w, "spin", "回転", [text(word, 0, spin, big)]),
        addScene(w, "scale", "拡大", [text(word, 0, { position: staticProp(vec3(20.3, 80.7)), scale: tween(vec3(1, 1, 1), vec3(2.3, 2.3, 1)) })]),
        addScene(w, "stroke", "縁取り", [text(word, 0, spin, { ...big, strokeWidth: staticProp(6) })]),
        addScene(w, "3d-camera", "3D・カメラ", [
          text(word, 0, { position: staticProp(vec3(160, 130, -60)), rotation: tween(vec3(20, -50, 5), vec3(-10, 55, 20)) }, big, { threeD: true }),
          camera(640, 360),
        ]),
        hugeScene,
      ],
    },
    composite: {
      modes,
      scenes: [
        addScene(w, "letters", "回転する文字40個だけ", letters(1), 1920, 1080),
        mixed,
        mixed2,
        hugeScene,
        addScene(w, "huge-blur", "巨大な文字4個＋ぼかし6", [...huge(), adjustment(100, ["blur", { blurriness: 6 }])], 1920, 1080),
      ],
    },
    export: { scenes: [mixed, mixed2, hugeScene], modes },
  };
}

// ─── 計測 ─────────────────────────────────────────────────────────────────────

interface FrameRun { ms: number[]; pixels: ImageData[]; edges: Uint8Array[]; quads: number; filterPasses: number; textLayers: number; textRasters: number; gpuFrames: number; failures: Record<string, number> }

/** 四角形の辺から 1.5px 以内を 1 にしたマスク（「縁」と「内側」の差を分けて報告するため）。 */
function edgeMask(layers: ReturnType<Awaited<ReturnType<typeof createCompFrameCaptureContext>>["renderer"]["getExportLayers"]>, w: number, h: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  for (const l of layers) {
    const im = l.directImageCapture;
    const q = l.directSolidCapture ? solidQuad(l.directSolidCapture, w, h)
      : im ? imageQuad(im, im.image.clientWidth || im.image.naturalWidth, im.image.clientHeight || im.image.naturalHeight, w, h)
        : null;
    if (!q) continue;
    const [ux, uy, vx, vy, u0, v0] = q.uniforms as unknown as [number, number, number, number, number, number];
    const ku = Math.hypot(ux, uy), kv = Math.hypot(vx, vy);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const u = ux * (x + 0.5) + uy * (y + 0.5) + u0, v = vx * (x + 0.5) + vy * (y + 0.5) + v0;
      if (Math.abs(Math.min(u / ku, (1 - u) / ku, v / kv, (1 - v) / kv)) < 1.5) mask[y * w + x] = 1;
    }
  }
  return mask;
}

/** 画面端から 10px 以内。色ずれは端の列だけ差が大きくなるので分ける。 */
function borderMask(w: number, h: number): Uint8Array {
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x < 10 || y < 10 || x >= w - 10 || y >= h - 10) mask[y * w + x] = 1;
  }
  return mask;
}

/** 書き出しと同じ合成を 1 フレームずつ行う。keep = 画素を残す（比較用）。残さないときは 1px だけ読んで GPU の完了を待つ。 */
async function runFrames(project: Project, fs: MemoryFs, comp: TimelineComposition, mode: Mode, frames: number[], keep: Suite["parity"]["mask"] | false): Promise<FrameRun> {
  applyMode(mode);
  const ctx = await createCompFrameCaptureContext(project, comp.id, fs, { textQuality: "precise" });
  const out: FrameRun = { ms: [], pixels: [], edges: [], quads: 0, gpuFrames: 0, filterPasses: 0, textLayers: 0, textRasters: 0, failures: {} };
  const b = comp.background!;
  const bg = `rgba(${[b.r, b.g, b.b].map((v) => Math.round(v * 255)).join(",")},${b.a})`;
  try {
    const draw = async (f: number) => {
      ctx.renderer.renderFrame(resolve(comp, f, { expressions: ctx.evaluator }), f);
      await ctx.renderer.flushRasterEffects();
      await ctx.renderer.flushVideoFrames();
      await Promise.all([...ctx.renderer.getRoot()!.querySelectorAll("img")].map((i) => i.decode()));
      const t0 = performance.now();
      const c = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg, {
        enableGpuCompositor: true, cacheStaticLayerCaptures: true,
        directSolidCaptures: true, directImageCaptures: true, directVideoCaptures: true, directTextCaptures: true,
      });
      const px = c.getContext("2d")!.getImageData(0, 0, keep ? c.width : 1, keep ? c.height : 1);
      out.ms.push(performance.now() - t0);
      if (keep) { out.pixels.push(px); out.edges.push(
        keep === "quads" ? edgeMask(ctx.renderer.getExportLayers(), ctx.nw, ctx.nh) : borderMask(ctx.nw, ctx.nh)); }
    };
    await draw(frames[0]!); // 素材の初回転送と shader 準備は数えない
    out.ms = []; out.pixels = []; out.edges = [];
    applyMode(mode);
    for (const f of frames) await draw(f);
    const st = getWebGpuCompositorStats();
    out.filterPasses = (flags.__mafterGpuFilterPasses ?? 0) / frames.length;
    // 最初のコマ（計測外）で画像化し終えていれば 0。
    out.textRasters = flags.__mafterGpuTextRasters ?? 0;
    out.textLayers = (flags.__mafterGpuTextLayers ?? 0) / frames.length;
    out.quads = (flags.__mafterGpuQuadLayers ?? 0) / frames.length;
    out.gpuFrames = mode.webgpu ? st.frames : flags.__mafterGpuCompositorFrames ?? 0;
    out.failures = { ...st.failures };
    return out;
  } finally {
    ctx.dispose();
    releaseWebGl2RetainedSources();
    releaseWebGpuRetainedSources();
  }
}

interface ExportRun { ms: number; droppedVideoCallbacks: number; format: string; quads: number; filterPasses: number; textLayers: number; textRasters: number; gpuFrames: number; deferred: number; settleMs: number; failures: Record<string, number>; fallbackReason?: string }

async function runExport(project: Project, fs: MemoryFs, comp: TimelineComposition, mode: Mode, format: ExportConfig["format"], frames: number): Promise<ExportRun> {
  applyMode(mode);
  const t0 = performance.now();
  const r = await exportComposition(project, comp.id, fs, { range: [0, frames], fps: 30, scale: 1, format, alpha: false }, () => {});
  const ms = performance.now() - t0;
  const st = getWebGpuCompositorStats();
  return {
    ms: Math.round(ms), droppedVideoCallbacks, format: r.format, quads: (flags.__mafterGpuQuadLayers ?? 0) / frames,
    filterPasses: (flags.__mafterGpuFilterPasses ?? 0) / frames, textLayers: (flags.__mafterGpuTextLayers ?? 0) / frames,
    textRasters: flags.__mafterGpuTextRasters ?? 0, // 書き出し全体の合計。動くだけの文字なら 1 個につき 1
    gpuFrames: mode.webgpu ? st.frames : flags.__mafterGpuCompositorFrames ?? 0,
    deferred: st.deferredFrames, settleMs: Math.round(st.settleMs), failures: { ...st.failures },
    ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
  };
}

async function environment(): Promise<Record<string, unknown>> {
  const gl = document.createElement("canvas").getContext("webgl2");
  const ext = gl?.getExtension("WEBGL_debug_renderer_info");
  const renderer = gl ? String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : null;
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  const info = (await navigator.gpu?.requestAdapter().catch(() => null))?.info;
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const x = c.getContext("2d")!;
  x.setTransform(1, 0, 0, 1, 100.25, 100.25);
  x.fillRect(0, 0, 40, 40);
  return {
    ua: navigator.userAgent,
    webgl: renderer,
    webgpu: info ? { vendor: info.vendor, architecture: info.architecture } : null,
    canvas2d: x.getImageData(100, 100, 1, 1).data[3] !== 144 ? "gpu" : "cpu", // CPU 描画の角は 0.75 × 0.75
    cores: navigator.hardwareConcurrency,
    build: (import.meta.env.VITE_BENCH_BUILD as string | undefined) ?? "local",
  };
}

// ─── 画面 ─────────────────────────────────────────────────────────────────────

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.textContent = text;
  e.style.cssText = style;
  return e;
}

function table(head: string[], rows: string[][]): HTMLTableElement {
  const t = el("table", "", "border-collapse:collapse;margin:8px 0 20px");
  for (const [i, cells] of [head, ...rows].entries()) {
    const tr = t.insertRow();
    for (const c of cells) tr.append(el(i ? "td" : "th", c, "border:1px solid #555;padding:6px 10px;text-align:left"));
  }
  return t;
}

/** 差の大きいフレームを 今まで / 新 / 差×8 で並べる。 */
function preview(label: string, a: ImageData, b: ImageData): HTMLElement {
  const box = el("div", "", "margin:0 0 16px");
  box.append(el("div", label));
  const d = new ImageData(a.width, a.height);
  for (let i = 0; i < d.data.length; i += 4) {
    for (let c = 0; c < 3; c++) d.data[i + c] = Math.abs(a.data[i + c]! - b.data[i + c]!) * 8;
    d.data[i + 3] = 255;
  }
  for (const [name, img] of [["今まで", a], ["新", b], ["差を8倍に強調", d]] as const) {
    const fig = el("figure", "", "display:inline-block;box-sizing:border-box;width:32%;margin:4px 1% 4px 0");
    const c = el("canvas", "", "display:block;max-width:100%");
    c.width = img.width; c.height = img.height;
    c.getContext("2d")!.putImageData(img, 0, 0);
    fig.append(c, el("figcaption", name, "font-size:12px;color:#aaa"));
    box.append(fig);
  }
  return box;
}

type CompositeRow = { ms: number; quads: number; filterPasses: number; textLayers: number; textRasters: number; gpuFrames: number; failures: Record<string, number>; all: number[] };
type ExportRow = ExportRun & { all: number[] };

async function runSuite(
  w: World, suite: Suite, params: BenchParams, webgpu: boolean, say: (text: string) => void,
): Promise<{ data: Record<string, unknown>; unstable: boolean; view: HTMLElement }> {
  const usable = (modes: Mode[]) => modes.filter((m) => webgpu || !m.webgpu);
  const { project, fs } = w;

  // 1. 見た目: 先頭の方式（今まで）を基準に差を見る。
  const [base, ...others] = usable(suite.parity.modes) as [Mode, ...Mode[]];
  const diff: Record<string, Record<string, PixelDiff & { box?: number; quads: number; filterPasses: number; textLayers: number; textRasters: number; gpuFrames: number }>> = {};
  const nextFrameMax: Record<string, number> = {};
  const previews: HTMLElement[] = [];
  for (const [i, s] of suite.parity.scenes.entries()) {
    say(`見た目の差を確認中… ${i + 1}/${suite.parity.scenes.length}`);
    const { frames, mask } = suite.parity;
    const a = await runFrames(project, fs, s.comp, base, frames, mask);
    // 隣のコマとの差。小さすぎると、コマの取り違えを見つけられない。
    if (frames.length > 1) {
      const d = diffPixels(a.pixels.slice(1), a.pixels.slice(0, -1), a.edges.slice(1));
      nextFrameMax[s.name] = Math.max(d.edge, d.inner);
    }
    const row: (typeof diff)[string] = (diff[s.name] = {});
    for (const m of others) {
      const r = await runFrames(project, fs, s.comp, m, frames, mask);
      row[m.id] = { ...diffPixels(a.pixels, r.pixels, a.edges), ...(mask === "text" ? { box: maxBoxDiff(a.pixels, r.pixels) } : {}),
        quads: r.quads, filterPasses: r.filterPasses, textLayers: r.textLayers, textRasters: r.textRasters, gpuFrames: r.gpuFrames };
      const at = frames.length >> 1;
      if (m.id === suite.parity.shown) previews.push(preview(s.label, a.pixels[at]!, r.pixels[at]!));
    }
  }

  // 2. 合成だけの 1 フレーム時間。GPU のクロック変動が片方に偏らないよう交互に測る。
  const composite: Record<string, Record<string, CompositeRow>> = {};
  const list = Array.from({ length: suite.frames }, (_, i) => i % 30);
  for (const s of suite.composite?.scenes ?? []) {
    const rows: Record<string, CompositeRow> = (composite[s.name] = {});
    const samples: Record<string, number[]> = {};
    for (let k = 0; k < params.runs; k++) for (const m of usable(suite.composite!.modes)) {
      say(`合成の速さを計測中… ${s.label} ${k + 1}/${params.runs}（${m.label}）`);
      const r = await runFrames(project, fs, s.comp, m, list, false);
      (samples[m.id] ??= []).push(...r.ms);
      rows[m.id] = { ms: +median(samples[m.id]!).toFixed(2), quads: r.quads, filterPasses: r.filterPasses, textLayers: r.textLayers, textRasters: r.textRasters, gpuFrames: r.gpuFrames,
        failures: r.failures, all: [...(rows[m.id]?.all ?? []), +median(r.ms).toFixed(2)] };
    }
  }

  // 3. 書き出し全体。最初の 1 周は準備運動として捨てる。
  const exports: Record<string, Record<string, ExportRow>> = {};
  const exportModes = usable(suite.export.modes);
  const jobs = suite.export.scenes.flatMap((scene) => params.formats.map((format) => ({ scene, format, key: `${scene.name}/${format}` })));
  for (const { scene, format, key } of jobs) {
    const runs: Record<string, ExportRun[]> = {};
    for (let k = 0; k <= params.runs; k++) for (const m of exportModes) {
      say(`${format} 書き出しを計測中… ${scene.label} ${k}/${params.runs}（${m.label}）`);
      const r = await runExport(project, fs, scene.comp, m, format, suite.frames);
      if (k > 0) (runs[m.id] ??= []).push(r);
    }
    exports[key] = Object.fromEntries(Object.entries(runs).map(([id, rs]) => {
      const sorted = [...rs].sort((x, y) => x.ms - y.ms);
      return [id, { ...sorted[sorted.length >> 1]!, all: rs.map((r) => r.ms) }];
    }));
  }

  const view = el("section");
  view.append(el("h2", suite.title, "margin-top:32px"));
  const ratio = (from: number, v: number) => `${(from / v).toFixed(2)}倍`;
  for (const s of suite.composite?.scenes ?? []) {
    const modes = usable(suite.composite!.modes), rows = composite[s.name]!;
    view.append(el("h3", `合成の速さ: ${s.label}（1フレーム）`), table(["方式", "時間", "今までの速さとの比"],
      modes.map((m) => [m.label, `${rows[m.id]!.ms} ms`, ratio(rows[modes[0]!.id]!.ms, rows[m.id]!.ms)])));
  }
  for (const { scene, format, key } of jobs) {
    const rows = exports[key]!;
    view.append(el("h3", `${format} 書き出し: ${scene.label}（${suite.frames}フレーム）`),
      table(["方式", "時間", "今までの速さとの比", "出力"], exportModes.map((m) => [
        m.label, `${rows[m.id]!.ms} ms`, ratio(rows[exportModes[0]!.id]!.ms, rows[m.id]!.ms),
        rows[m.id]!.format === format ? "OK" : `${rows[m.id]!.format} に変更された`])));
  }
  const edgeName = suite.parity.mask === "quads" ? "縁" : "画面端";
  view.append(el("h3", "見た目の差（255段階での最大差）"), table(["シーン", ...others.map((m) => m.label)],
    suite.parity.scenes.map((s) => [s.label, ...others.map((m) => {
      const d = diff[s.name]![m.id]!;
      if (d.box !== undefined) return `5×5平均 ${d.box} / 1画素 ${Math.max(d.edge, d.inner)}`;
      return `${edgeName} ${d.edge} / 内側 ${d.inner}`;
    })])), ...previews);
  return {
    data: { frames: suite.frames, diff_vs_old: diff, nextFrameMax, ...(suite.composite ? { composite_ms_per_frame: composite } : {}), export: exports },
    // 同じ方式の測定が回ごとに 1.5 倍以上違うなら、他の処理の負荷などで揺れていて比べられない。
    unstable: [...Object.values(composite), ...Object.values(exports)].some((g) => Object.values(g).some((r) => isUnstable(r.all))),
    view,
  };
}

export async function runGpuBench(root: HTMLElement, search: string): Promise<void> {
  const params = readBenchParams(search);
  document.title = "GPUベンチ — Mafter Effect";
  root.style.cssText = "overflow:auto;box-sizing:border-box;padding:24px;background:#1b1b1f;color:#eee;font:15px/1.6 system-ui,sans-serif";
  const status = el("p", "準備中…", "font-size:18px;font-weight:bold");
  status.setAttribute("role", "status");
  const body = el("div");
  const nav = el("nav");
  const links: [string, string][] = [
    ["調整レイヤーと動画（PR #83）", "/?bench=gpu&tests=filters,video"],
    ["文字のGPU描画（PR #84）", "/?bench=gpu&tests=text"],
    ["動く画像・単色（PR #81）", "/?bench=gpu&tests=quads"],
    // 文字の比較ページはテスト用サイトにだけ置く（リポジトリには入れない）。
    ...(import.meta.env.VITE_BENCH_BUILD ? [["文字の描き方の比較（試作）", "/text-gpu-bench"] as [string, string]] : []),
  ];
  for (const [label, href] of links) {
    const a = el("a", label, "display:inline-block;margin-right:20px;color:#8cf");
    a.href = href;
    nav.append(a);
  }
  root.replaceChildren(
    el("h1", "GPUベンチ", "font-size:22px;margin:0"),
    el("p", "1〜2分かかります。このタブを表示したまま待ってください。保存済みのプロジェクトには触れません。", "color:#bbb"),
    nav, status, body,
  );
  let hidden = document.hidden;
  document.addEventListener("visibilitychange", () => { hidden ||= document.hidden; });

  const report: Record<string, unknown> = { bench: "gpu", v: 2, params };
  try {
    registerBuiltinComponents();
    registerBuiltinEffects();
    report.env = await environment();
    const w = await createWorld();
    const webgpu = await ensureWebGpuCompositor();
    report.webgpuOutput = webgpu ? getWebGpuCompositorStats().output : "unavailable";
    installOldVideoWait();
    const suites: Record<BenchTest, () => Suite | Promise<Suite>> = {
      quads: () => quadSuite(w, params), filters: () => filterSuite(w, params), video: () => videoSuite(w, params),
      text: () => textSuite(w, params),
    };
    let unstable = false;
    for (const [i, test] of params.tests.entries()) {
      const suite = await suites[test]();
      const r = await runSuite(w, suite, params, webgpu, (t) => { status.textContent = `${i + 1}/${params.tests.length} ${suite.title}: ${t}`; });
      report[suite.key] = r.data;
      unstable ||= r.unstable;
      body.append(r.view);
    }
    report.tabWasHidden = hidden;
    report.unstable = unstable;
    status.textContent = hidden ? "完了（途中でタブが隠れたので、速さは不正確かもしれません）"
      : unstable ? "完了（測るたびに速さが大きく変わりました。ほかの重い処理を止めて、もう一度開くと正確になります）" : "完了。下のボタンで結果をコピーして貼ってください。";
    report.ok = true;
  } catch (e) {
    report.ok = false;
    report.error = e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e);
    status.textContent = "途中で失敗しました。下のボタンで内容をコピーして貼ってください。";
  }

  const json = JSON.stringify(report);
  const out = el("textarea", "", "display:block;width:100%;height:240px;box-sizing:border-box;margin-top:8px;background:#111;color:#ddd;font:12px monospace");
  out.readOnly = true;
  out.value = json;
  out.setAttribute("aria-label", "計測結果のJSON");
  const copy = el("button", "結果をコピー", "font-size:16px;padding:10px 20px;cursor:pointer");
  copy.onclick = () => {
    navigator.clipboard.writeText(json).then(
      () => { copy.textContent = "コピーしました"; },
      () => { out.select(); copy.textContent = "Ctrl+C でコピーしてください"; },
    );
  };
  status.after(copy, out);
}
