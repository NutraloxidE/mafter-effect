// #78 Phase 2 — WebGPU compositor の parity / 直接 HTML 入力 / output lifetime ゲート。
//
// 同一 fixture・同一フレームを 4 方式で撮って比較する:
//   cpu      : Canvas2DCompositor（reference）
//   webgl2   : 既存 WebGL2 compositor
//   webgpu   : WebGPU compositor・レイヤは canvas 経由（native capture OFF → foreignObject canvas）
//   direct   : WebGPU compositor・native capture の描画済み要素を drawElementImageToTexture で直接入力
// 加えて directGpuSurface（WebGPU canvas をそのまま VideoFrame 化）で得た画素が 2D 複製経路と一致する
// ことを確認する（current texture の失効前に VideoFrame 化できている＝output lifetime の検証）。
//
// fixture: 全 normal + 3D（GPU 対象フレーム）/ 15 blend / mosaic 調整 + blend / 透過 comp + blend / 縮小書き出し。
// 負のコントロール: cpu では WebGPU frames=0、webgpu では elementUploads=0、direct では elementUploads>0。
//
// 使い方: `npm run dev` 起動後 `node bench-webgpu-compositor-parity.mjs`
//   WebGPU が無効な環境（headless の既定など）では WEBGPU_ARGS=1 で SwiftShader の WebGPU を有効化する。
//   BENCH_HEADED=1 で画面ありの Chrome。
// 出力: bench-webgpu-compositor-parity.json

import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";

const PORT = process.env.VERIFY_PORT ?? "5173";
const APP_URL = `https://localhost:${PORT}/`;
const OUT = join(dirname(fileURLToPath(import.meta.url)), "bench-webgpu-compositor-parity.json");
const FRAMES = [0, 9, 19];
const REPEAT = 3;
// 許容差の根拠: GL 版 blend パスと同じ式・同じ RGBA8 premultiplied accumulator。差は浮動小数の丸めと
// premultiplied round-trip（透過 comp の中間 alpha<1）だけ。既存 bench-gpu-raster-blend-parity と同水準。
const MAX_ABS = 3;
const MAX_MEAN = 0.5;
const HEADED = process.env.BENCH_HEADED === "1";
const ARGS = process.env.WEBGPU_ARGS === "1"
  ? ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
  : [];

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  headless: !HEADED,
  args: ARGS,
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") pageErrors.push(m.text()); });
await page.goto(APP_URL, { waitUntil: "networkidle" });
await page.evaluate(() => indexedDB.deleteDatabase("mafter-effect-fs"));
await page.reload({ waitUntil: "networkidle" });
await page.waitForFunction(() => window.__mafterEditorStore?.getState().getFs, { timeout: 20000 });
const ev = (fn, ...a) => page.evaluate(fn, ...a);

const env = await ev(async () => {
  const a = await navigator.gpu?.requestAdapter();
  return {
    userAgent: navigator.userAgent,
    webgpu: !!a,
    adapter: a?.info ? { vendor: a.info.vendor, architecture: a.info.architecture, fallback: a.info.isFallbackAdapter } : null,
  };
});
console.log("env:", env);
if (!env.webgpu) {
  console.error("FAIL — WebGPU adapter がない（WEBGPU_ARGS=1 を試す）");
  await browser.close();
  process.exit(2);
}

const BLENDS = [
  "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn",
  "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity",
];

const fixtures = await ev(async (blends) => {
  const s = () => window.__mafterEditorStore.getState();
  const W = 640, H = 360, DUR = 30;
  const objOf = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const kf = (a, b) => ({ value: a, keyframes: [
    { frame: 0, value: a, easing: { type: "linear" } }, { frame: 29, value: b, easing: { type: "linear" } }] });
  const solid = (name, color, size, z, pos, blend) => {
    const id = s().addSolid(name);
    const props = { color: { value: color, keyframes: [] }, size: { value: size, keyframes: [] } };
    s().updateObject(id, {
      zOrder: z, components: [{ type: "solid", props }],
      transform: { ...objOf(id).transform, position: pos.keyframes ? pos : { value: pos, keyframes: [] } },
    });
    if (blend) s().setBlendMode(id, blend);
    return id;
  };
  const comp = (name, bg = { r: 0.12, g: 0.1, b: 0.16, a: 1 }) => {
    const id = s().addTimelineComp(name, { width: W, height: H, fps: 30, duration: DUR });
    s().setCurrentComp(id);
    s().setCompBackground(bg);
    return id;
  };
  const text = (label, z) => { const t = s().addText(label); s().updateObject(t, { zOrder: z }); return t; };
  const out = {};

  out.normal3d = comp("normal3d");
  solid("A", { r: 0.9, g: 0.3, b: 0.2, a: 1 }, { x: 300, y: 180, z: 0 }, 1, kf({ x: 200, y: 160, z: 0 }, { x: 420, y: 200, z: 0 }));
  solid("B", { r: 0.2, g: 0.8, b: 0.9, a: 0.6 }, { x: 260, y: 220, z: 0 }, 2, { x: 360, y: 200, z: 0 });
  text("normal path", 3);
  { const d = solid("Depth", { r: 0.95, g: 0.85, b: 0.1, a: 1 }, { x: 200, y: 140, z: 0 }, 4, { x: 470, y: 120, z: 0 }); s().setThreeD(d, true); }

  out.blend15 = comp("blend15");
  solid("Grad", { r: 0.7, g: 0.45, b: 0.2, a: 1 }, { x: W, y: H, z: 0 }, 0, { x: W / 2, y: H / 2, z: 0 });
  text("backdrop text", 1);
  blends.forEach((mode, i) => {
    const col = { r: (i * 37 % 100) / 100, g: (i * 61 % 100) / 100, b: (i * 83 % 100) / 100, a: i % 3 === 0 ? 0.7 : 1 };
    solid(`M-${mode}`, col, { x: 110, y: 90, z: 0 }, 2 + i,
      kf({ x: 60 + (i % 5) * 120, y: 60 + Math.floor(i / 5) * 110, z: 0 }, { x: 80 + (i % 5) * 120, y: 70 + Math.floor(i / 5) * 110, z: 0 }), mode);
  });

  out.mosaic = comp("mosaic");
  solid("Bg", { r: 0.1, g: 0.5, b: 0.3, a: 1 }, { x: W, y: H, z: 0 }, 0, { x: W / 2, y: H / 2, z: 0 });
  solid("Move", { r: 1, g: 0.9, b: 0.3, a: 1 }, { x: 180, y: 120, z: 0 }, 1, kf({ x: 150, y: 180, z: 0 }, { x: 480, y: 180, z: 0 }));
  text("mosaic", 2);
  { const adj = s().addRasterAdjustmentLayer("Mosaic"); s().updateObject(adj, { zOrder: 3 }); s().addEffect(adj, "mosaic"); }
  solid("Over", { r: 0.2, g: 0.3, b: 0.9, a: 1 }, { x: 160, y: 100, z: 0 }, 4, { x: 520, y: 80, z: 0 }, "screen");

  out.transparent = comp("transparent", null);
  solid("Half", { r: 0.2, g: 0.8, b: 0.9, a: 0.5 }, { x: 320, y: 200, z: 0 }, 1, { x: 320, y: 180, z: 0 });
  solid("Mul", { r: 0.9, g: 0.4, b: 0.1, a: 0.8 }, { x: 200, y: 160, z: 0 }, 2, kf({ x: 250, y: 160, z: 0 }, { x: 400, y: 200, z: 0 }), "multiply");
  text("alpha", 3);

  await s().saveToFs();
  return out;
}, BLENDS);
console.log("fixtures:", fixtures);

async function run(mode, compId) {
  return ev(async (opts) => {
    const g = globalThis;
    g.__mafterGpuCompositor = opts.mode !== "cpu";
    g.__mafterWebGpuCompositor = opts.mode === "webgpu" || opts.mode === "direct";
    g.__mafterNativeCapture = opts.mode === "direct" ? undefined : false;
    const wg = await import("/src/runtime/compositor/WebGpuCompositor.ts");
    const nc = await import("/src/runtime/nativeElementCapture.ts");
    const { compositeExportFrame } = await import("/src/runtime/exportComposite.ts");
    const { resolve } = await import("/src/runtime/resolve.ts");
    const cap = await import("/src/runtime/compFrameCapture.ts");
    const s = window.__mafterEditorStore.getState();
    const comp = s.project.compositions.find((c) => c.id === opts.compId);
    const ctx = await cap.createCompFrameCaptureContext(s.project, opts.compId, s.getFs(), { textQuality: "precise" });
    const bg = comp.background
      ? `rgba(${Math.round(comp.background.r * 255)},${Math.round(comp.background.g * 255)},${Math.round(comp.background.b * 255)},${comp.background.a})`
      : "transparent";
    const read = (canvas) => {
      const c = document.createElement("canvas"); c.width = canvas.width; c.height = canvas.height;
      const x = c.getContext("2d"); x.drawImage(canvas, 0, 0);
      return Array.from(x.getImageData(0, 0, c.width, c.height).data);
    };
    // VideoFrame の RGBA を読む（directGpuSurface: current texture 失効前に VideoFrame 化できたかの検証）。
    const readVideoFrame = async (canvas) => {
      const vf = new VideoFrame(canvas, { timestamp: 0 });
      try {
        const c = new OffscreenCanvas(vf.displayWidth, vf.displayHeight);
        const x = c.getContext("2d"); x.drawImage(vf, 0, 0);
        return Array.from(x.getImageData(0, 0, c.width, c.height).data);
      } finally { vf.close(); }
    };
    const render = async (f) => {
      ctx.renderer.renderFrame(resolve(comp, f, { expressions: ctx.evaluator }), f);
      await ctx.renderer.flushRasterEffects();
      await ctx.renderer.flushVideoFrames(4000);
      await new Promise((r) => setTimeout(r, 0));
    };
    const frames = {};
    const surface = {};
    const scaled = {};
    const ms = [];
    try {
      await render(opts.frames[0]);
      await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg); // warm-up（device/pipeline/probe）
      wg.resetWebGpuCompositorStats();
      nc.resetNativeCaptureStats();
      for (let r = 0; r < opts.repeat; r++) {
        for (const f of opts.frames) {
          await render(f);
          const t0 = performance.now();
          const canvas = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg);
          ms.push(performance.now() - t0);
          if (r > 0) continue;
          frames[f] = read(canvas);
          if (opts.mode !== "cpu") {
            // exporter と同じく await の続き（同一 task）で VideoFrame 化する。
            const direct = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg, {
              enableGpuCompositor: true, directGpuSurface: true,
            });
            surface[f] = await readVideoFrame(direct);
          }
          const half = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw / 2, ctx.nh / 2, bg);
          scaled[f] = read(half);
        }
      }
    } finally { ctx.dispose(); }
    return {
      frames, surface, scaled, ms,
      webgpu: wg.getWebGpuCompositorStats(),
      native: nc.getNativeCaptureStats(),
      glFrames: globalThis.__mafterGpuCompositorFrames ?? 0,
    };
  }, { mode, compId, frames: FRAMES, repeat: REPEAT });
}

function diff(a, b) {
  if (!a || !b || a.length !== b.length) return { maxAbs: 999, mean: 999, sizeMatch: false };
  let maxAbs = 0, sum = 0;
  for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > maxAbs) maxAbs = d; sum += d; }
  return { maxAbs, mean: +(sum / a.length).toFixed(4), sizeMatch: true };
}
const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(2); };
const MODES = ["cpu", "webgl2", "webgpu", "direct"];

const report = { when: new Date().toISOString(), headed: HEADED, env, frames: FRAMES, tolerance: { MAX_ABS, MAX_MEAN }, fixtures: {} };
let fail = 0;
for (const [name, compId] of Object.entries(fixtures)) {
  const res = {};
  for (const m of MODES) res[m] = await run(m, compId);
  const entry = { modes: {} };
  for (const m of MODES) {
    const perFrame = {};
    let worstAbs = 0, worstMean = 0;
    for (const f of FRAMES) {
      const d = diff(res.cpu.frames[f], res[m].frames[f]);
      const ds = diff(res.cpu.scaled[f], res[m].scaled[f]);
      // directGpuSurface（VideoFrame）は同じ方式の 2D 複製と比べる（lifetime の検証なので同方式比較）。
      const dv = m === "cpu" ? null : diff(res[m].frames[f], res[m].surface[f]);
      perFrame[f] = { vsCpu: d, scaledVsCpu: ds, videoFrameVsCopy: dv };
      worstAbs = Math.max(worstAbs, d.maxAbs, ds.maxAbs, dv?.maxAbs ?? 0);
      worstMean = Math.max(worstMean, d.mean, ds.mean, dv?.mean ?? 0);
    }
    const st = res[m].webgpu;
    let control = true;
    if (m === "cpu" || m === "webgl2") control = st.frames === 0;
    if (m === "webgpu") control = st.frames > 0 && st.elementUploads === 0 && Object.keys(st.failures).length === 0;
    if (m === "direct") control = st.frames > 0 && st.elementUploads > 0 && Object.keys(st.failures).length === 0;
    if (m === "webgl2") control = control && res[m].glFrames > 0;
    const ok = control && worstAbs <= MAX_ABS && worstMean <= MAX_MEAN;
    if (!ok) fail++;
    entry.modes[m] = { ok, worstAbs, worstMean, medianMs: median(res[m].ms), webgpu: st, native: res[m].native, perFrame };
    console.log(
      `${name.padEnd(12)} ${m.padEnd(7)} maxAbs=${String(worstAbs).padStart(3)} mean=${worstMean.toFixed(3)} `
      + `ms=${String(median(res[m].ms)).padStart(7)} gpuFrames=${st.frames} elemUp=${st.elementUploads} `
      + `canvasUp=${st.canvasUploads} fail=${JSON.stringify(st.failures)} ${ok ? "OK" : "FAIL"}`,
    );
  }
  report.fixtures[name] = entry;
}
report.pageErrors = pageErrors.slice(0, 10);
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log("pageErrors:", pageErrors.length, pageErrors.slice(0, 3));
await browser.close();
if (fail === 0) console.log("\nWEBGPU COMPOSITOR PARITY PASS");
else { console.error(`\nWEBGPU COMPOSITOR PARITY FAIL — ${fail} case(s)`); process.exit(1); }
