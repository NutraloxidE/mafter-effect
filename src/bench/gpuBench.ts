// #78 — 実機 GPU ベンチ。`/?bench=gpu` で開くと編集画面の代わりにこれが動き、結果を JSON でコピーできる。
//
// GPU のないクラウドでは測れない「実機での速さ」と「見た目の差」を、開発環境なしで測ってもらうためのもの。
// 素材とプロジェクトはその場で作って MemoryFs に置くので、保存済みのユーザーのプロジェクトには触れない。
//
// URL 引数（省略可）: layers=8 frames=60 runs=3 formats=webm,mp4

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
import { readBenchParams } from "./benchParams";
import { diffPixels, isUnstable, median, type PixelDiff } from "./benchStats";

interface Mode {
  id: string;
  label: string;
  quads: boolean | "unrotated";
  webgpu: boolean;
  /** 1 = 毎フレーム完了を待つ。undefined = 既定（先行あり）。 */
  inFlight?: number;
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

type Flags = {
  __mafterGpuQuads?: boolean | "unrotated";
  __mafterWebGpuCompositor?: boolean;
  __mafterWebGpuFramesInFlight?: number;
  __mafterGpuQuadLayers?: number;
  __mafterGpuCompositorFrames?: number;
};
const flags = globalThis as Flags;

function applyMode(m: Mode): void {
  flags.__mafterGpuQuads = m.quads;
  flags.__mafterWebGpuCompositor = m.webgpu;
  flags.__mafterWebGpuFramesInFlight = m.inFlight;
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

async function buildScenes(layers: number): Promise<{ project: Project; fs: MemoryFs; parity: Scene[]; speed: Scene }> {
  const fs = new MemoryFs();
  const project = createProject({ name: "GPU bench" });
  const importImage = async (alpha: boolean): Promise<Component> => {
    const id = newObjectId();
    const path = `assets/${id}.png`;
    await fs.write(path, await paint(alpha));
    project.assets.push({ id, path, kind: "image", meta: { width: alpha ? 320 : 300, height: alpha ? 200 : 180, mime: "image/png" } });
    return { type: "image", props: { asset: id, fit: "contain" } };
  };
  const png = await importImage(true);
  const opaque = await importImage(false);
  const solid = (r: number, g: number, b: number, a: number): Component =>
    ({ type: "solid", props: { color: staticProp({ r, g, b, a }), size: staticProp(vec3(260, 150)) } });

  const scene = (name: string, label: string, objects: SceneObject[], width = 640, height = 360): Scene => {
    const comp: TimelineComposition = {
      id: newObjectId(), name, kind: "timeline", width, height, fps: 30, duration: DURATION,
      background: { r: 0.12, g: 0.1, b: 0.16, a: 1 }, objects,
    };
    project.compositions.push(comp);
    return { name, label, comp };
  };
  const move = tween(vec3(260.3, 150.7), vec3(400.9, 210.2));
  const spin = { position: move, rotation: tween(vec3(0, 0, 7), vec3(0, 0, 64)) };
  const parity = [
    scene("solid-move", "単色・移動", [layer(solid(0.2, 0.8, 0.9, 1), 0, { position: move })]),
    scene("solid-spin", "単色・回転", [layer(solid(0.9, 0.4, 0.1, 0.6), 0, spin)]),
    scene("image-move", "画像・移動", [layer(png, 0, { position: move })]),
    scene("image-spin", "画像・回転", [layer(opaque, 0, spin)]),
    scene("mixed", "重ね・ブレンド", [
      layer(solid(0.6, 0.5, 0.3, 1), 0, { position: staticProp(vec3(320, 180)) }),
      layer(solid(0.9, 0.4, 0.1, 0.8), 1, spin, "multiply"),
      layer(png, 2, spin),
    ]),
  ];
  const speed = scene("speed", `1080p・動く画像${layers}枚`, Array.from({ length: layers }, (_, i) => {
    const at = vec3(300 + (i % 8) * 150, 250 + (i % 3) * 200);
    return layer(i % 2 ? opaque : png, i, {
      position: tween(at, vec3(at.x + 120, at.y + 80)),
      rotation: tween(vec3(0, 0, i * 20), vec3(0, 0, i * 20 + 40)),
      scale: staticProp(vec3(1.6, 1.6, 1)),
    });
  }), 1920, 1080);
  return { project, fs, parity, speed };
}

// ─── 計測 ─────────────────────────────────────────────────────────────────────

interface FrameRun { ms: number[]; pixels: ImageData[]; edges: Uint8Array[]; quads: number; gpuFrames: number; failures: Record<string, number> }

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

/** 書き出しと同じ合成を 1 フレームずつ行う。keep = 画素を残す（比較用）。残さないときは 1px だけ読んで GPU の完了を待つ。 */
async function runFrames(project: Project, fs: MemoryFs, comp: TimelineComposition, mode: Mode, frames: number[], keep: boolean): Promise<FrameRun> {
  applyMode(mode);
  const ctx = await createCompFrameCaptureContext(project, comp.id, fs, { textQuality: "precise" });
  const out: FrameRun = { ms: [], pixels: [], edges: [], quads: 0, gpuFrames: 0, failures: {} };
  const b = comp.background!;
  const bg = `rgba(${[b.r, b.g, b.b].map((v) => Math.round(v * 255)).join(",")},${b.a})`;
  try {
    const draw = async (f: number) => {
      ctx.renderer.renderFrame(resolve(comp, f, { expressions: ctx.evaluator }), f);
      await ctx.renderer.flushRasterEffects();
      await Promise.all([...ctx.renderer.getRoot()!.querySelectorAll("img")].map((i) => i.decode()));
      const t0 = performance.now();
      const c = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg, {
        enableGpuCompositor: true, cacheStaticLayerCaptures: true,
        directSolidCaptures: true, directImageCaptures: true, directVideoCaptures: true,
      });
      const px = c.getContext("2d")!.getImageData(0, 0, keep ? c.width : 1, keep ? c.height : 1);
      out.ms.push(performance.now() - t0);
      if (keep) { out.pixels.push(px); out.edges.push(edgeMask(ctx.renderer.getExportLayers(), ctx.nw, ctx.nh)); }
    };
    await draw(frames[0]!); // 素材の初回転送と shader 準備は数えない
    out.ms = []; out.pixels = []; out.edges = [];
    applyMode(mode);
    for (const f of frames) await draw(f);
    const st = getWebGpuCompositorStats();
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

interface ExportRun { ms: number; format: string; quads: number; gpuFrames: number; deferred: number; settleMs: number; failures: Record<string, number>; fallbackReason?: string }

async function runExport(project: Project, fs: MemoryFs, comp: TimelineComposition, mode: Mode, format: ExportConfig["format"], frames: number): Promise<ExportRun> {
  applyMode(mode);
  const t0 = performance.now();
  const r = await exportComposition(project, comp.id, fs, { range: [0, frames], fps: 30, scale: 1, format, alpha: false }, () => {});
  const ms = performance.now() - t0;
  const st = getWebGpuCompositorStats();
  return {
    ms: Math.round(ms), format: r.format, quads: (flags.__mafterGpuQuadLayers ?? 0) / frames,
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

export async function runGpuBench(root: HTMLElement, search: string): Promise<void> {
  const params = readBenchParams(search);
  document.title = "GPUベンチ — Mafter Effect";
  root.style.cssText = "overflow:auto;box-sizing:border-box;padding:24px;background:#1b1b1f;color:#eee;font:15px/1.6 system-ui,sans-serif";
  const status = el("p", "準備中…", "font-size:18px;font-weight:bold");
  status.setAttribute("role", "status");
  const body = el("div");
  root.replaceChildren(
    el("h1", "GPUベンチ", "font-size:22px;margin:0"),
    el("p", "開いたまま、このタブを表示しておいてください。保存済みのプロジェクトには触れません。", "color:#bbb"),
    status, body,
  );
  let hidden = document.hidden;
  document.addEventListener("visibilitychange", () => { hidden ||= document.hidden; });

  const report: Record<string, unknown> = { bench: "gpu", v: 1, params };
  try {
    registerBuiltinComponents();
    registerBuiltinEffects();
    report.env = await environment();
    const { project, fs, parity, speed } = await buildScenes(params.layers);
    const webgpu = await ensureWebGpuCompositor();
    report.webgpuOutput = webgpu ? getWebGpuCompositorStats().output : "unavailable";
    const usable = (modes: Mode[]) => modes.filter((m) => webgpu || !m.webgpu);

    // 1. 見た目: 今までの WebGL2（既定）を基準に、新しい描き方との差を見る。
    const parityModes: Mode[] = usable([
      ...COMPOSITE_MODES.slice(1),
      { id: "webgl2-unrotated", label: "WebGL2・回転だけ今まで", quads: "unrotated", webgpu: false },
    ]);
    const diffs: Record<string, Record<string, PixelDiff & { quads: number; gpuFrames: number }>> = {};
    const previews: HTMLElement[] = [];
    for (const [i, s] of parity.entries()) {
      status.textContent = `1/3 見た目の差を確認中… ${i + 1}/${parity.length}`;
      const base = await runFrames(project, fs, s.comp, OLD, [0, 9, 19], true);
      const row: (typeof diffs)[string] = (diffs[s.name] = {});
      for (const m of parityModes) {
        const r = await runFrames(project, fs, s.comp, m, [0, 9, 19], true);
        row[m.id] = { ...diffPixels(base.pixels, r.pixels, base.edges), quads: r.quads, gpuFrames: r.gpuFrames };
        if (m.id === "webgl2-new") previews.push(preview(s.label, base.pixels[1]!, r.pixels[1]!));
      }
    }
    report.diff_vs_webgl2_old = diffs;

    // 2. 合成だけの 1 フレーム時間。GPU のクロック変動が片方に偏らないよう交互に測る。
    const frames = Array.from({ length: params.frames }, (_, i) => i % 30);
    const comp: Record<string, { ms: number; quads: number; gpuFrames: number; failures: Record<string, number>; all: number[] }> = {};
    const samples: Record<string, number[]> = {};
    for (let k = 0; k < params.runs; k++) for (const m of usable(COMPOSITE_MODES)) {
      status.textContent = `2/3 合成の速さを計測中… ${k + 1}/${params.runs}（${m.label}）`;
      const r = await runFrames(project, fs, speed.comp, m, frames, false);
      (samples[m.id] ??= []).push(...r.ms);
      comp[m.id] = { ms: +median(samples[m.id]!).toFixed(2), quads: r.quads, gpuFrames: r.gpuFrames, failures: r.failures,
        all: [...(comp[m.id]?.all ?? []), +median(r.ms).toFixed(2)] };
    }
    report.composite_ms_per_frame = comp;

    // 3. 書き出し全体。最初の 1 周は準備運動として捨てる。
    const exports: Record<string, Record<string, ExportRun & { all: number[] }>> = {};
    for (const format of params.formats) {
      const runs: Record<string, ExportRun[]> = {};
      for (let k = 0; k <= params.runs; k++) for (const m of usable(EXPORT_MODES)) {
        status.textContent = `3/3 ${format} 書き出しを計測中… ${k}/${params.runs}（${m.label}）`;
        const r = await runExport(project, fs, speed.comp, m, format, params.frames);
        if (k > 0) (runs[m.id] ??= []).push(r);
      }
      exports[format] = Object.fromEntries(Object.entries(runs).map(([id, rs]) => {
        const sorted = [...rs].sort((a, b) => a.ms - b.ms);
        return [id, { ...sorted[sorted.length >> 1]!, all: rs.map((r) => r.ms) }];
      }));
    }
    report.export = exports;
    report.tabWasHidden = hidden;
    // 同じ方式の測定が回ごとに 1.5 倍以上違うなら、他の処理の負荷などで揺れていて比べられない。
    const unstable = [comp, ...Object.values(exports)].some((g) => Object.values(g).some((r) => isUnstable(r.all)));
    report.unstable = unstable;

    const ratio = (base: number, v: number) => `${(base / v).toFixed(2)}倍`;
    const speedRows = usable(COMPOSITE_MODES).map((m) =>
      [m.label, `${comp[m.id]!.ms} ms`, ratio(comp[OLD.id]!.ms, comp[m.id]!.ms)]);
    body.append(el("h2", `合成の速さ（${speed.label}・1フレーム）`), table(["方式", "時間", "今までの速さとの比"], speedRows));
    for (const [format, r] of Object.entries(exports)) {
      body.append(el("h2", `${format} 書き出し（${params.frames}フレーム）`), table(["方式", "時間", "今までの速さとの比", "出力"],
        usable(EXPORT_MODES).map((m) => [m.label, `${r[m.id]!.ms} ms`, ratio(r[OLD.id]!.ms, r[m.id]!.ms),
          r[m.id]!.format === format ? "OK" : `${r[m.id]!.format} に変更された`])));
    }
    body.append(el("h2", "見た目の差（255段階での最大差）"), table(["シーン", ...parityModes.map((m) => m.label)],
      parity.map((s) => [s.label, ...parityModes.map((m) => {
        const d = diffs[s.name]![m.id]!;
        return `縁 ${d.edge} / 内側 ${d.inner}`;
      })])), ...previews);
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
