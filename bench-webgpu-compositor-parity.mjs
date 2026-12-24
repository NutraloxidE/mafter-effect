// #78 Phase 2 — WebGPU compositor の parity / 直接 HTML 入力 / output lifetime ゲート。
//
// 同一 fixture・同一フレームを複数方式で撮って比較する:
//   cpu             : Canvas2DCompositor（reference）
//   cpu-native      : Canvas2DCompositor・レイヤ = native capture（WebGPU を含まない native capture だけの差）
//   webgl2          : 既存 WebGL2 compositor
//   webgpu-canvas   : WebGPU・出力 = WebGPU canvas 提示（強制）・レイヤ = foreignObject canvas
//   webgpu-readback : WebGPU・出力 = buffer 読み戻し（強制）・レイヤ = foreignObject canvas
//   native-upload   : WebGPU（出力は probe 選択）・レイヤ = native capture の canvas を upload
//   direct          : WebGPU（出力は probe 選択）・レイヤ = drawElementImageToTexture で直接入力
// 切り分け: webgpu-canvas vs webgpu-readback = 出力方式の差 / native-upload vs cpu = native capture +
// 合成の差 / direct vs native-upload = 直接入力（texture への HTML ラスタライズ）だけの差 /
// cpu-native vs cpu = native capture（drawElementImage）と foreignObject のラスタライズ差 /
// native-upload・direct vs cpu-native = native 入力を揃えたときの WebGPU 合成の差（vsCpuNative・診断）。
// 加えて directGpuSurface（WebGPU canvas をそのまま VideoFrame 化）で得た画素が 2D 複製経路と一致する
// ことを確認する（current texture の失効前に VideoFrame 化できている＝output lifetime の検証）。
// exporter が directGpuSurface を使うのは不透明出力だけなので、透過 comp ではこの検査をしない。
//
// 局在化: 各比較で許容差超え画素数・bbox・チャネル別 max を出し、blend15 は blend mode ごとのセル
// （矩形）で maxAbs を出す（どの mode が崩れているかを 1 回の実行で特定する）。
//
// fixture: 全 normal + 3D / 15 blend / mosaic 調整 + blend / 透過 comp + blend / 灰色帯上の非分離 blend
// （ClipColor 0/0 回帰）/ 縮小書き出し。
// 負のコントロール: cpu・webgl2 では WebGPU frames=0、canvas 経由では elementUploads=0、direct では >0、
// readback 強制では readbackFrames>0、canvas 強制では readbackFrames=0。
//
// 使い方: `npm run dev` 起動後 `node bench-webgpu-compositor-parity.mjs`
//   WebGPU が無効な環境（headless の既定など）では WEBGPU_ARGS=1 で SwiftShader の WebGPU を有効化する。
//   BENCH_HEADED=1 で画面ありの Chrome。BENCH_MODES=cpu,webgpu-readback のように方式を、
//   BENCH_FIXTURES=blend15,mosaic のように fixture を絞れる。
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

  // 非分離 blend の ClipColor 分母 0 回帰: 全チャネル同値の灰色 backdrop では lum(c) と c の丸め差で
  // n<0 / x>1 かつ分母 0 になりうる → 0/0=NaN が source alpha=0 の画素でも backdrop を黒く潰した。
  // どの灰色で丸め出るかは GPU 依存なので複数の灰色の帯を敷き、その上を非分離 4 mode の層が覆う（層の
  // 透明部分が帯の大半に掛かる）。
  out.greyNonSep = comp("greyNonSep");
  [1, 2, 3, 64, 127, 128, 200, 250, 251, 252, 253, 254].forEach((k, i) => {
    const v = k / 255;
    solid(`Grey-${k}`, { r: v, g: v, b: v, a: 1 }, { x: W / 12 + 1, y: H, z: 0 }, i * 0.01, { x: (i + 0.5) * W / 12, y: H / 2, z: 0 });
  });
  ["hue", "saturation", "color", "luminosity"].forEach((mode, i) => {
    solid(`N-${mode}`, { r: 0.2 + 0.2 * i, g: 0.6, b: 0.9 - 0.2 * i, a: 0.8 }, { x: 60, y: 60, z: 0 }, 1 + i, { x: 100 + i * 140, y: 60, z: 0 }, mode);
  });

  await s().saveToFs();
  return out;
}, BLENDS);
console.log("fixtures:", fixtures);

async function run(mode, compId, opaque) {
  return ev(async (opts) => {
    const g = globalThis;
    const m = opts.mode;
    const isWebGpu = m.startsWith("webgpu") || m === "native-upload" || m === "direct";
    g.__mafterGpuCompositor = m !== "cpu" && m !== "cpu-native";
    g.__mafterWebGpuCompositor = isWebGpu;
    g.__mafterNativeCapture = m === "native-upload" || m === "direct" || m === "cpu-native" ? undefined : false;
    g.__mafterWebGpuDirectInput = m === "direct" ? undefined : false;
    g.__mafterWebGpuOutput = m === "webgpu-canvas" ? "canvas" : m === "webgpu-readback" ? "readback" : undefined;
    const wg = await import("/src/runtime/compositor/WebGpuCompositor.ts");
    wg.__disposeWebGpuCompositor(); // 出力方式を mode ごとに選び直す（probe / 強制）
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
          if (opts.mode !== "cpu" && opts.mode !== "cpu-native" && opts.opaque) {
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
  }, { mode, compId, frames: FRAMES, repeat: REPEAT, opaque });
}

// W は fixture の幅（全 fixture 共通 640・縮小は 320）。localization 用に幅を渡す。
function diff(a, b, w) {
  if (!a || !b || a.length !== b.length) return { maxAbs: 999, mean: 999, sizeMatch: false };
  let maxAbs = 0, sum = 0, over = 0;
  const ch = [0, 0, 0, 0];
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let o = 0; o < a.length; o += 4) {
    let px = 0;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a[o + c] - b[o + c]);
      sum += d;
      if (d > ch[c]) ch[c] = d;
      if (d > px) px = d;
    }
    if (px > maxAbs) maxAbs = px;
    if (px > MAX_ABS) {
      const p = o >> 2, x = p % w, y = Math.floor(p / w);
      over++;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    }
  }
  return {
    maxAbs, mean: +(sum / a.length).toFixed(4), sizeMatch: true,
    overPx: over, bbox: over ? [x0, y0, x1, y1] : null, channelMax: ch,
  };
}

// blend15 のセル（solid の中心 = position・110×90・frame 0→29 で x+20 / y+10）ごとの maxAbs。
function blendCells(a, b, w, frame, scale = 1) {
  const out = {};
  if (!a || !b || a.length !== b.length) return out;
  BLENDS.forEach((mode, i) => {
    const t = frame / 29;
    const cx = (60 + (i % 5) * 120 + 20 * t) * scale, cy = (60 + Math.floor(i / 5) * 110 + 10 * t) * scale;
    const hx = 55 * scale, hy = 45 * scale;
    let m = 0, worst = null;
    for (let y = Math.max(0, Math.floor(cy - hy)); y < Math.ceil(cy + hy); y++) {
      for (let x = Math.max(0, Math.floor(cx - hx)); x < Math.min(w, Math.ceil(cx + hx)); x++) {
        const o = (y * w + x) * 4;
        for (let c = 0; c < 4; c++) {
          const d = Math.abs(a[o + c] - b[o + c]);
          if (d > m) { m = d; worst = { x, y, ref: a.slice(o, o + 4), got: b.slice(o, o + 4) }; }
        }
      }
    }
    out[mode] = m > MAX_ABS ? { maxAbs: m, worst } : { maxAbs: m };
  });
  return out;
}
const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(2); };
const ALL_MODES = ["cpu", "cpu-native", "webgl2", "webgpu-canvas", "webgpu-readback", "native-upload", "direct"];
const MODES = process.env.BENCH_MODES ? ["cpu", ...process.env.BENCH_MODES.split(",").filter((m) => m !== "cpu")] : ALL_MODES;
const W = 640;
const OPAQUE = { normal3d: true, blend15: true, mosaic: true, transparent: false, greyNonSep: true };

const report = { when: new Date().toISOString(), headed: HEADED, env, frames: FRAMES, tolerance: { MAX_ABS, MAX_MEAN }, fixtures: {} };
let fail = 0;
const ONLY = process.env.BENCH_FIXTURES?.split(",");
for (const [name, compId] of Object.entries(fixtures)) {
  if (ONLY && !ONLY.includes(name)) continue;
  const res = {};
  for (const m of MODES) res[m] = await run(m, compId, OPAQUE[name]);
  const entry = { modes: {} };
  for (const m of MODES) {
    const perFrame = {};
    let worstAbs = 0, worstMean = 0;
    for (const f of FRAMES) {
      const d = diff(res.cpu.frames[f], res[m].frames[f], W);
      const ds = diff(res.cpu.scaled[f], res[m].scaled[f], W / 2);
      // directGpuSurface（VideoFrame）は同じ方式の 2D 複製と比べる（lifetime の検証なので同方式比較）。
      const dv = m === "cpu" || m === "cpu-native" || !OPAQUE[name] ? null : diff(res[m].frames[f], res[m].surface[f], W);
      // 診断用（ゲートしない）: 同じ式の WebGL2 との差・直接入力だけの差。
      const vsWebgl2 = m !== "cpu" && m !== "cpu-native" && m !== "webgl2" && res.webgl2 ? diff(res.webgl2.frames[f], res[m].frames[f], W) : null;
      const vsNativeUpload = m === "direct" && res["native-upload"]
        ? diff(res["native-upload"].frames[f], res[m].frames[f], W) : null;
      const vsCpuNative = (m === "native-upload" || m === "direct") && res["cpu-native"]
        ? diff(res["cpu-native"].frames[f], res[m].frames[f], W) : null;
      const cells = name === "blend15" && m !== "cpu" ? blendCells(res.cpu.frames[f], res[m].frames[f], W, f) : undefined;
      perFrame[f] = { vsCpu: d, scaledVsCpu: ds, videoFrameVsCopy: dv, vsWebgl2, vsNativeUpload, vsCpuNative, cells };
      worstAbs = Math.max(worstAbs, d.maxAbs, ds.maxAbs, dv?.maxAbs ?? 0);
      worstMean = Math.max(worstMean, d.mean, ds.mean, dv?.mean ?? 0);
    }
    const st = res[m].webgpu;
    const noFail = Object.keys(st.failures).length === 0;
    let control = true;
    if (m === "cpu" || m === "webgl2") control = st.frames === 0;
    if (m === "cpu-native") control = st.frames === 0 && res[m].native.hits > 0;
    if (m === "webgl2") control = control && res[m].glFrames > 0;
    if (m === "webgpu-canvas") control = st.frames > 0 && st.readbackFrames === 0 && st.elementUploads === 0 && noFail;
    if (m === "webgpu-readback") control = st.frames > 0 && st.readbackFrames > 0 && st.elementUploads === 0 && noFail;
    if (m === "native-upload") control = st.frames > 0 && st.elementUploads === 0 && res[m].native.hits > 0 && noFail;
    if (m === "direct") control = st.frames > 0 && st.elementUploads > 0 && noFail;
    const ok = control && worstAbs <= MAX_ABS && worstMean <= MAX_MEAN;
    if (!ok) fail++;
    entry.modes[m] = { ok, control, worstAbs, worstMean, medianMs: median(res[m].ms), webgpu: st, native: res[m].native, perFrame };
    const badCells = name === "blend15" && m !== "cpu"
      ? [...new Set(FRAMES.flatMap((f) => Object.entries(perFrame[f].cells ?? {}).filter(([, c]) => c.maxAbs > MAX_ABS).map(([k]) => k)))]
      : [];
    const w2 = FRAMES.map((f) => perFrame[f].vsWebgl2?.maxAbs).filter((x) => x != null);
    const nu = FRAMES.map((f) => perFrame[f].vsNativeUpload?.maxAbs).filter((x) => x != null);
    const cn = FRAMES.map((f) => perFrame[f].vsCpuNative?.maxAbs).filter((x) => x != null);
    const nat = res[m].native;
    const natBreak = nat.hits || nat.cloneMsTotal
      ? ` nativeMs/capture(clone/media/paint/draw)=${[nat.cloneMsTotal, nat.mediaWaitMsTotal, nat.paintWaitMsTotal, nat.drawMsTotal]
        .map((x) => (x / Math.max(1, nat.hits)).toFixed(1)).join("/")}` : "";
    console.log(
      `${name.padEnd(12)} ${m.padEnd(15)} maxAbs=${String(worstAbs).padStart(3)} mean=${worstMean.toFixed(3)} `
      + `ms=${String(median(res[m].ms)).padStart(7)} out=${st.output ?? "-"} gpuFrames=${st.frames} submits=${st.submits} `
      + `elemUp=${st.elementUploads} canvasUp=${st.canvasUploads} fail=${JSON.stringify(st.failures)}`
      + (st.frames ? ` perFrameMs(up/settle/rb/fin)=${[st.uploadMs, st.settleMs, st.readbackMs, st.finishMs].map((x) => (x / st.frames).toFixed(1)).join("/")}` : "")
      + (w2.length ? ` vsGL=${Math.max(...w2)}` : "") + (nu.length ? ` vsNativeUpload=${Math.max(...nu)}` : "")
      + (cn.length ? ` vsCpuNative=${Math.max(...cn)}` : "") + natBreak
      + (badCells.length ? ` badCells=${badCells.join(",")}` : "")
      + ` ${ok ? "OK" : control ? "FAIL" : "FAIL(control)"}`,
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
