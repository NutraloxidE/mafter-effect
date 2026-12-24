// #78 — 内容の変わらないレイヤ texture の保持（retainedSourceCache）の画素一致・転送数・速度ゲート。
//
// 各 backend で保持 on / off を同じフレーム列で描き、画素差 0 を要求する。CPU 合成との差も既存の許容差で見る。
// fixture: 全 normal / 15 blend 混在 / 途中で現れて動き出して消えるレイヤ（保持の開始・変化・解放）。
// 負のコントロール: off では再利用 0、on では再利用 > 0。最後に webm を実際に書き出し、on / off の
// ファイルが同一であること（保持した texture が最終出力に入っても画が変わらないこと）を確認する。
//
// 使い方: `npm run dev` 起動後 `node bench-retained-sources.mjs`
//   WebGPU が既定で使えない環境では WEBGPU_ARGS=1（SwiftShader）。BENCH_HEADED=1 で画面ありの Chrome。
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";

const PORT = process.env.VERIFY_PORT ?? "5173";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "bench-retained-sources.json");
const FRAMES = Number(process.env.BENCH_FRAMES ?? 12);
const MAX_ABS = 3;
const ARGS = process.env.WEBGPU_ARGS === "1"
  ? ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
  : [];

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  headless: process.env.BENCH_HEADED !== "1",
  args: ARGS,
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
await page.goto(`${process.env.VERIFY_SCHEME ?? "https"}://localhost:${PORT}/`, { waitUntil: "networkidle" });
await page.evaluate(() => indexedDB.deleteDatabase("mafter-effect-fs"));
await page.reload({ waitUntil: "networkidle" });
await page.waitForFunction(() => window.__mafterEditorStore?.getState().getFs, { timeout: 20000 });

const fixtures = await page.evaluate(async () => {
  const s = () => window.__mafterEditorStore.getState();
  const W = 1280, H = 720;
  const objOf = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const still = (value) => ({ value, keyframes: [] });
  const keys = (...ks) => ({ value: ks[0][1], keyframes: ks.map(([frame, value]) => ({ frame, value, easing: { type: "linear" } })) });
  const p = (x, y) => ({ x, y, z: 0 });
  const solid = (name, i, z, position, blend, patch = {}) => {
    const id = s().addSolid(name);
    const color = { r: (i * 37 % 100) / 100, g: (i * 61 % 100) / 100, b: (i * 83 % 100) / 100, a: i % 3 === 0 ? 0.6 : 1 };
    s().updateObject(id, {
      zOrder: z, components: [{ type: "solid", props: { color: still(color), size: still(p(260, 180)) } }],
      transform: { ...objOf(id).transform, position }, ...patch,
    });
    if (blend) s().setBlendMode(id, blend);
  };
  const text = (label, z, x, y) => {
    const id = s().addText(label);
    s().updateObject(id, { zOrder: z, transform: { ...objOf(id).transform, position: still(p(x, y)) } });
  };
  const comp = (name) => {
    const id = s().addTimelineComp(name, { width: W, height: H, fps: 30, duration: 60 });
    s().setCurrentComp(id);
    s().setCompBackground({ r: 0.12, g: 0.1, b: 0.16, a: 1 });
    return id;
  };
  const at = (i) => p(170 + (i % 5) * 220, 130 + Math.floor(i / 5) * 200);
  const out = {};

  out.normal = comp("normal");
  for (let i = 0; i < 6; i++) solid(`S${i}`, i + 1, i, still(at(i)));
  text("retained", 10, 500, 400);
  solid("Move", 9, 11, keys([0, p(200, 500)], [59, p(1100, 500)]));

  out.blend = comp("blend");
  solid("Base", 5, 0, still(p(640, 360)));
  text("mixed", 1, 300, 300);
  ["multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light",
    "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"]
    .forEach((m, i) => {
      solid(`N-${m}`, i + 2, 2 + i * 2, still(at(i)));
      solid(`B-${m}`, i + 7, 3 + i * 2, still(p(at(i).x + 60, at(i).y + 40)), m);
    });
  solid("Move", 9, 60, keys([0, p(200, 500)], [59, p(1100, 500)]));

  out.lifecycle = comp("lifecycle");
  solid("Base", 5, 0, still(p(640, 360)));
  solid("HoldMoveHold", 4, 1, keys([3, p(300, 300)], [6, p(900, 400)]));
  const born = Object.keys(objOf(s().project.compositions.find((c) => c.id === out.lifecycle).objects[0].id));
  solid("Late", 7, 2, still(p(500, 200)), null, born.includes("inPoint") ? { inPoint: 4, outPoint: 8 } : {});
  solid("LateBlend", 8, 3, still(p(800, 300)), "screen", born.includes("inPoint") ? { inPoint: 5, outPoint: 9 } : {});
  await s().saveToFs();
  return { ids: out, hasInPoint: born.includes("inPoint") };
});
if (!fixtures.hasInPoint) console.warn("inPoint が無いので出現・消失は検査していない");

const run = (compId) => page.evaluate(async ({ compId, frames }) => {
  const wg = await import("/src/runtime/compositor/WebGpuCompositor.ts");
  const gl = await import("/src/runtime/compositor/WebGL2Compositor.ts");
  const { compositeExportFrame } = await import("/src/runtime/exportComposite.ts");
  const { resolve } = await import("/src/runtime/resolve.ts");
  const cap = await import("/src/runtime/compFrameCapture.ts");
  const s = window.__mafterEditorStore.getState();
  const comp = s.project.compositions.find((c) => c.id === compId);
  const b = comp.background;
  const bg = `rgba(${[b.r, b.g, b.b].map((v) => Math.round(v * 255))},${b.a})`;
  const g = globalThis;
  g.__mafterNativeCapture = false; // capture 方式の差を混ぜない
  const shots = {};
  const res = {};
  for (const mode of ["cpu", "webgl2-off", "webgl2-on", "webgpu-off", "webgpu-on"]) {
    const gpu = mode !== "cpu";
    g.__mafterRetainedSources = mode.endsWith("-on");
    g.__mafterWebGpuCompositor = mode.startsWith("webgpu");
    const ctx = await cap.createCompFrameCaptureContext(s.project, compId, s.getFs(), { textQuality: "precise" });
    const options = {
      enableGpuCompositor: gpu, cacheStaticLayerCaptures: true,
      directSolidCaptures: true, directImageCaptures: true, directVideoCaptures: true,
    };
    const ms = [];
    shots[mode] = [];
    try {
      const draw = async (f) => {
        ctx.renderer.renderFrame(resolve(comp, f, { expressions: ctx.evaluator }), f);
        await ctx.renderer.flushRasterEffects();
        await new Promise((r) => setTimeout(r, 0));
        const t0 = performance.now();
        const c = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg, options);
        const px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; // GPU の完了まで含める
        return [px, performance.now() - t0];
      };
      await draw(0); // device / pipeline の準備を計測から外す
      gl.releaseWebGl2RetainedSources();
      wg.releaseWebGpuRetainedSources();
      wg.resetWebGpuCompositorStats();
      g.__mafterGpuSourceUse = { uploads: 0, reuses: 0 };
      g.__mafterGpuCompositorFrames = 0;
      for (let f = 0; f < frames; f++) {
        const [px, t] = await draw(f);
        shots[mode].push(px);
        ms.push(t);
      }
    } finally { ctx.dispose(); }
    const st = wg.getWebGpuCompositorStats();
    // 先頭 3 フレームは保持の準備中なので速度の標本に入れない。
    const steady = ms.slice(3).sort((x, y) => x - y);
    res[mode] = {
      medianMs: +steady[steady.length >> 1].toFixed(1), ...g.__mafterGpuSourceUse,
      glFrames: g.__mafterGpuCompositorFrames, gpuFrames: st.frames, submits: st.submits, failures: st.failures,
    };
    gl.releaseWebGl2RetainedSources();
    wg.releaseWebGpuRetainedSources();
  }
  const worst = (a, b2) => {
    let m = 0;
    for (let f = 0; f < a.length; f++) for (let i = 0; i < a[f].length; i++) m = Math.max(m, Math.abs(a[f][i] - b2[f][i]));
    return m;
  };
  let changed = 0;
  for (let i = 0; i < shots.cpu[0].length; i += 4) if (shots.cpu[0][i] !== shots.cpu.at(-1)[i]) changed++;
  for (const b3 of ["webgl2", "webgpu"]) {
    res[`${b3}-off`].vsCpu = worst(shots.cpu, shots[`${b3}-off`]);
    res[`${b3}-on`].vsCpu = worst(shots.cpu, shots[`${b3}-on`]);
    res[`${b3}-on`].vsOff = worst(shots[`${b3}-off`], shots[`${b3}-on`]);
  }
  return { res, changed };
}, { compId, frames: FRAMES });

const report = { when: new Date().toISOString(), frames: FRAMES, size: "1280x720", args: ARGS, fixtures: {} };
let fail = 0;
const check = (ok, label) => { if (!ok) { fail++; console.error(`  FAIL ${label}`); } };
for (const [name, id] of Object.entries(fixtures.ids)) {
  const { res, changed } = await run(id);
  report.fixtures[name] = res;
  for (const [mode, r] of Object.entries(res)) console.log(name.padEnd(10), mode.padEnd(11), JSON.stringify(r));
  check(changed > 0, `${name}: フレーム間で画が変わっていない`);
  for (const b of ["webgl2", "webgpu"]) {
    const on = res[`${b}-on`], off = res[`${b}-off`], used = b === "webgl2" ? "glFrames" : "gpuFrames";
    check(on[used] === FRAMES && off[used] === FRAMES, `${name}/${b}: 別 backend へ落ちた`);
    check(off.reuses === 0 && on.reuses > 0 && on.uploads < off.uploads, `${name}/${b}: 保持の on/off が効いていない`);
    check(on.vsOff === 0, `${name}/${b}: on/off で画素が違う (${on.vsOff})`);
    check(Math.max(on.vsCpu, off.vsCpu) <= MAX_ABS, `${name}/${b}: CPU との差 ${on.vsCpu}/${off.vsCpu}`);
  }
}

report.export = await page.evaluate(async ({ compId, frames }) => {
  const { exportComposition } = await import("/src/runtime/exporter.ts");
  const s = window.__mafterEditorStore.getState();
  const g = globalThis;
  g.__mafterWebGpuCompositor = false;
  const out = {};
  for (const on of [false, true]) {
    g.__mafterRetainedSources = on;
    g.__mafterGpuSourceUse = { uploads: 0, reuses: 0 };
    const t0 = performance.now();
    const r = await exportComposition(s.project, compId, s.getFs(), {
      range: [0, frames], fps: 30, scale: 1, format: "webm", alpha: false,
    }, () => {});
    const ms = Math.round(performance.now() - t0);
    const buf = new Uint8Array(await r.blob.arrayBuffer());
    // コンテナの日時などの差に左右されないよう、復号した画素の hash で比べる。
    const v = document.createElement("video");
    v.src = URL.createObjectURL(r.blob); v.muted = true;
    await new Promise((ok, ng) => { v.onloadeddata = ok; v.onerror = () => ng(new Error("decode")); });
    const c = document.createElement("canvas"); c.width = v.videoWidth; c.height = v.videoHeight;
    const x = c.getContext("2d", { willReadFrequently: true });
    const hashes = [];
    for (let f = 0; f < frames; f++) {
      await new Promise((ok) => { v.onseeked = ok; v.currentTime = (f + 0.5) / 30; });
      x.drawImage(v, 0, 0);
      const d = await crypto.subtle.digest("SHA-256", x.getImageData(0, 0, c.width, c.height).data);
      hashes.push([...new Uint8Array(d)].slice(0, 6).join("-"));
    }
    out[on ? "on" : "off"] = { format: r.format, ms, bytes: buf.length, ...g.__mafterGpuSourceUse, hashes };
  }
  return out;
}, { compId: fixtures.ids.blend, frames: FRAMES });
const { on, off } = report.export;
const same = on.hashes.every((h, i) => h === off.hashes[i]);
const distinct = new Set(on.hashes).size;
console.log("export webm", JSON.stringify({ off: { ...off, hashes: undefined }, on: { ...on, hashes: undefined }, same, distinct }));
check(on.format === "webm" && off.format === "webm", "webm で書き出せていない");
check(on.reuses > 0 && off.reuses === 0, "書き出しで保持の on/off が効いていない");
check(same && distinct > 1, "書き出した動画のフレームが on/off で違う");

writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
await browser.close();
if (fail) { console.error(`RETAINED SOURCES FAIL — ${fail}`); process.exit(1); }
console.log("RETAINED SOURCES PASS");
