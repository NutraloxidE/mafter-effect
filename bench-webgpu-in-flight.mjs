// #78 — WebGPU 書き出しで毎フレームの完了を待たない経路（runWithDeferredWebGpu）の画素一致・採用・復旧・速度ゲート。
//
// 同じ comp を webm に書き出し、VideoEncoder に渡った全フレームの画素を比べる。
//   wait     : __mafterWebGpuFramesInFlight = 1（毎フレーム完了を待つ従来動作・基準）
//   inflight : 既定（3 フレーム先行）。wait と完全一致し、全フレームが待たずに進んだこと
//   error-*  : 途中 / 最後のフレームで検証エラーを注入。1 回だけやり直し、最終出力が wait と一致すること
//   lost     : 途中で GPU device を破棄。やり直して書き出しが完了すること
// 負のコントロール: wait では deferredFrames = 0、エラーなしではやり直し 0。
//
// 使い方: `npm run dev` 起動後 `node bench-webgpu-in-flight.mjs`
//   実 GPU がない環境では WEBGPU_ARGS=2 BENCH_HEADED=1 を付けて xvfb-run で起動する（headless では
//   WebGPU canvas が真っ黒になり、この経路を検証できない）。
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";

const PORT = process.env.VERIFY_PORT ?? "5173";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "bench-webgpu-in-flight.json");
const FRAMES = 12;
const ARGS = process.env.WEBGPU_ARGS === "2"
  ? ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader", "--use-gl=angle", "--use-angle=swiftshader",
    "--enable-features=Vulkan", "--use-vulkan=swiftshader", "--disable-vulkan-surface", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"]
  : [];
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  headless: process.env.BENCH_HEADED !== "1",
  args: ARGS,
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
await page.goto(`https://localhost:${PORT}/`, { waitUntil: "networkidle" });
await page.evaluate(() => indexedDB.deleteDatabase("mafter-effect-fs"));
await page.reload({ waitUntil: "networkidle" });
await page.waitForFunction(() => window.__mafterEditorStore?.getState().getFs, { timeout: 20000 });

const report = await page.evaluate(async (FRAMES) => {
  const wg = await import("/src/runtime/compositor/WebGpuCompositor.ts");
  const { exportComposition } = await import("/src/runtime/exporter.ts");
  const s = () => window.__mafterEditorStore.getState();
  const objOf = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const p = (x, y, z = 0) => ({ x, y, z });
  const keys = (a, b) => ({ value: a, keyframes: [
    { frame: 0, value: a, easing: { type: "linear" } }, { frame: 29, value: b, easing: { type: "linear" } }] });
  const c = document.createElement("canvas"); c.width = 300; c.height = 180;
  const x = c.getContext("2d");
  const grad = x.createLinearGradient(0, 0, 300, 180); grad.addColorStop(0, "#f36"); grad.addColorStop(1, "#29c");
  x.fillStyle = grad; x.fillRect(0, 0, 300, 180); x.fillStyle = "#fff"; x.font = "bold 60px sans-serif"; x.fillText("Abc", 40, 110);
  const asset = await s().importImageAsset(new File([await new Promise((r) => c.toBlob(r, "image/png"))], "a.png", { type: "image/png" }));
  const build = (name, w, h, n) => {
    const id = s().addTimelineComp(name, { width: w, height: h, fps: 30, duration: 30 });
    s().setCurrentComp(id);
    for (let i = 0; i < n; i++) {
      const o = s().addImageLayer(asset);
      const at = p(w * (0.2 + 0.6 * i / n), h * (0.3 + 0.2 * (i % 3)));
      s().updateObject(o, {
        transform: { ...objOf(o).transform, position: keys(at, p(at.x + w / 5, at.y + 40)), rotation: keys(p(0, 0, i * 20), p(0, 0, i * 20 + 60)) },
        ...(i === 1 ? { blendMode: "multiply" } : {}),
      });
    }
    return id;
  };
  const small = build("small", 640, 360, 4);
  const large = build("large", 1920, 1080, 8);
  await s().saveToFs();

  const g = globalThis;
  g.__mafterNativeCapture = false;
  const pop = GPUDevice.prototype.popErrorScope;
  const encode = VideoEncoder.prototype.encode;
  const run = async (compId, { webgpu = true, inFlight, fault, faultFrame = 0, capture = true }) => {
    g.__mafterWebGpuCompositor = webgpu;
    g.__mafterWebGpuFramesInFlight = inFlight;
    if (webgpu) await wg.ensureWebGpuCompositor();
    wg.resetWebGpuCompositorStats();
    const shots = new Map();
    let encoded = 0, pops = 0;
    VideoEncoder.prototype.encode = function (vf, o) {
      encoded++;
      if (capture) {
        const k = new OffscreenCanvas(vf.displayWidth, vf.displayHeight).getContext("2d", { willReadFrequently: true });
        k.drawImage(vf, 0, 0);
        shots.set(vf.timestamp, k.getImageData(0, 0, vf.displayWidth, vf.displayHeight).data);
      }
      return encode.call(this, vf, o);
    };
    // 1 フレームにつき 2 回呼ばれる（validation / out-of-memory）。
    GPUDevice.prototype.popErrorScope = function () {
      const real = pop.call(this);
      if (!fault || pops++ !== faultFrame * 2) return real;
      if (fault === "lost") { this.destroy(); return real; }
      return real.then(() => ({ message: "injected" }));
    };
    try {
      const t0 = performance.now();
      const r = await exportComposition(s().project, compId, s().getFs(), { range: [0, FRAMES], fps: 30, scale: 1, format: "webm", alpha: false }, () => {});
      const ms = performance.now() - t0;
      const st = wg.getWebGpuCompositorStats();
      return { shots, info: { format: r.format, bytes: r.blob.size, ms: Math.round(ms), encoded, gpuFrames: st.frames,
        deferred: st.deferredFrames, settleMs: +st.settleMs.toFixed(1), output: st.output, failures: st.failures } };
    } finally {
      GPUDevice.prototype.popErrorScope = pop;
      VideoEncoder.prototype.encode = encode;
    }
  };
  const diff = (a, b) => {
    let max = 0;
    for (const [t, px] of a) { const q = b.get(t); if (!q) return -1; for (let i = 0; i < px.length; i++) max = Math.max(max, Math.abs(px[i] - q[i])); }
    return a.size === b.size ? max : -1;
  };
  const out = { parity: {}, speed: {} };
  const base = await run(small, { inFlight: 1 });
  out.parity.wait = base.info;
  const all = [...base.shots.values()];
  out.minFrameToFrame = Math.min(...all.slice(1).map((px, i) => px.reduce((n, v, k) => n + (Math.abs(v - all[i][k]) > 8 ? 1 : 0), 0)));
  for (const [name, o] of Object.entries({
    inflight: {},
    "error-middle": { fault: "error", faultFrame: 4 },
    "error-last": { fault: "error", faultFrame: FRAMES - 1 },
    lost: { fault: "lost", faultFrame: 4 },
  })) {
    const r = await run(small, o);
    out.parity[name] = { ...r.info, maxDiff: diff(base.shots, r.shots) };
  }
  // 各方式を交互に 3 回（先頭の 1 組は捨てる）。
  const modes = { webgl2: { webgpu: false }, wait: { inFlight: 1 }, inflight: {} };
  const runs = { webgl2: [], wait: [], inflight: [] };
  for (let k = 0; k < 4; k++) for (const m of Object.keys(modes)) {
    const r = await run(large, { ...modes[m], capture: false });
    if (k > 0) runs[m].push(r.info);
  }
  for (const m of Object.keys(modes)) out.speed[m] = runs[m].sort((a, b) => a.ms - b.ms)[1];
  return out;
}, FRAMES);

let fail = 0;
const check = (ok, label) => { if (!ok) { fail++; console.error(`  FAIL ${label}`); } };
for (const [k, v] of [...Object.entries(report.parity), ...Object.entries(report.speed).map(([k, v]) => [`1080p ${k}`, v])]) console.log(k.padEnd(14), JSON.stringify(v));
const { wait, inflight, lost } = report.parity;
check(report.minFrameToFrame > 100, "隣り合うフレームが同じ画（取り違えを検出できない）");
check(wait.output === "canvas", "canvas 出力ではない（この経路の対象外）");
check(wait.deferred === 0 && wait.gpuFrames === FRAMES, "wait: 対照が成立していない");
check(inflight.deferred === FRAMES && inflight.gpuFrames === FRAMES && inflight.encoded === FRAMES && inflight.maxDiff === 0, "inflight: 採用 / 画素");
for (const k of ["error-middle", "error-last"]) {
  const r = report.parity[k];
  check(r.failures.deferred === 1 && r.encoded > FRAMES && r.format === "webm" && r.maxDiff === 0, `${k}: やり直し / 画素`);
}
// device を失うと WebGL2 へ落ちてよい。回転した縁などの backend 差だけを許す。
check(lost.encoded > FRAMES && lost.format === "webm" && lost.maxDiff >= 0 && lost.maxDiff <= 3, "lost: やり直し / 画素");
check(report.speed.inflight.deferred === FRAMES && report.speed.wait.deferred === 0, "speed: 採用");
writeFileSync(OUT, JSON.stringify({ when: new Date().toISOString(), args: ARGS, ...report }, null, 2) + "\n");
await browser.close();
if (fail) { console.error(`WEBGPU IN-FLIGHT FAIL — ${fail}`); process.exit(1); }
console.log("WEBGPU IN-FLIGHT PASS");
