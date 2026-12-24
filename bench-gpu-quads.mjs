// #78 — image / solid を「素材 1 回転送 + 座標」で GPU 描画する経路（gpuQuad.ts）の画素一致・採用・速度ゲート。
//
// 各 case を cpu / 従来（off）/ quad（on）で描き、CPU（Canvas2D）との差を既存の許容差で見る。
// 差は「内側」と「縁」（四角形の辺から 1.5px 以内）に分けて見る。回転した縁の濃さは Canvas2D 自身も
// CPU 描画と GPU 描画で最大 64 違うので、縁は許容差を分けて報告する（内側は緩めない。ただし画像の内側は
// CPU 描画の Canvas2D が補間の重みを 1/16 に丸める移動だけの場合に、白黒の境目で縦横 8 ずつずれる）。
// 採用の証拠は「出力に描いた quad 数」。負のコントロール: off では 0、SVG と非 normal blend では on でも 0。
// 最後に webm を書き出して、最終出力でも quad が使われ、画が従来と揃うことを確認する。
//
// 使い方: `npm run dev` 起動後 `node bench-gpu-quads.mjs`
//   WebGPU が既定で使えない環境では WEBGPU_ARGS=1（SwiftShader）。BENCH_HEADED=1 で画面ありの Chrome。
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";

const PORT = process.env.VERIFY_PORT ?? "5173";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "bench-gpu-quads.json");
const MAX_ABS = 3;
const MAX_INNER_IMAGE = 16;
const MAX_ROTATED_EDGE = 64;
// GPU で描く Canvas2D は縁の濃さが 8 段階なので、回転していない小数 px の縁（特に角）も連続値とずれる。
const MAX_GPU_RASTER_EDGE = 64;
const MAX_MEAN = 0.5;
const ARGS = process.env.WEBGPU_ARGS === "1"
  ? ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
  // WebGPU canvas 出力も動く構成。
  : process.env.WEBGPU_ARGS === "2"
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

const cases = await page.evaluate(async () => {
  const s = () => window.__mafterEditorStore.getState();
  const objOf = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const still = (value) => ({ value, keyframes: [] });
  const keys = (a, b) => ({ value: a, keyframes: [
    { frame: 0, value: a, easing: { type: "linear" } }, { frame: 29, value: b, easing: { type: "linear" } }] });
  const p = (x, y, z = 0) => ({ x, y, z });
  const paint = (w, h, alpha) => {
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, w, h); g.addColorStop(0, "#f36"); g.addColorStop(1, "#29c");
    if (alpha) { x.globalAlpha = 0.8; x.beginPath(); x.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, 7); x.fillStyle = g; x.fill(); }
    else { x.fillStyle = g; x.fillRect(0, 0, w, h); }
    x.globalAlpha = 1; x.fillStyle = "#fff"; x.font = `bold ${h / 3}px sans-serif`; x.fillText("Abc", w * 0.15, h * 0.6);
    return c;
  };
  const file = async (c, type, name) => new File([await new Promise((r) => c.toBlob(r, type, 0.95))], name, { type });
  const png = await s().importImageAsset(await file(paint(320, 200, true), "image/png", "a.png"));
  const opaque = await s().importImageAsset(await file(paint(300, 180, false), "image/png", "b.png"));
  // EXIF Orientation=6（表示時に 90 度回る JPEG）。
  const jpg = new Uint8Array(await (await file(paint(240, 160, false), "image/jpeg", "c.jpg")).arrayBuffer());
  const exif = new Uint8Array([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8,
    0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
  const rotated = await s().importImageAsset(new File([jpg.slice(0, 2), exif, jpg.slice(2)], "c.jpg", { type: "image/jpeg" }));
  const svg = await s().importImageAsset(new File(
    ['<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><circle cx="60" cy="40" r="35" fill="#fc0"/></svg>'],
    "d.svg", { type: "image/svg+xml" }));

  const comp = (name, w = 640, h = 360) => {
    const id = s().addTimelineComp(name, { width: w, height: h, fps: 30, duration: 30 });
    s().setCurrentComp(id);
    s().setCompBackground({ r: 0.12, g: 0.1, b: 0.16, a: 1 });
    return id;
  };
  const image = (asset, transform, patch = {}) => {
    const id = s().addImageLayer(asset);
    s().updateObject(id, { transform: { ...objOf(id).transform, ...transform }, ...patch });
    return id;
  };
  const solid = (transform, color = { r: 0.2, g: 0.8, b: 0.9, a: 1 }, size = p(260, 150), patch = {}) => {
    const id = s().addSolid("S");
    s().updateObject(id, {
      components: [{ type: "solid", props: { color: still(color), size: still(size) } }],
      transform: { ...objOf(id).transform, ...transform }, ...patch,
    });
    return id;
  };
  const move = keys(p(260.3, 150.7), p(400.9, 210.2));
  const spin = { position: move, rotation: keys(p(0, 0, 7), p(0, 0, 64)) };
  const out = [];
  const add = (name, build, quads) => { const id = comp(name); build(); out.push({ name, id, quads }); };
  add("solid-move", () => solid({ position: move }), 1);
  add("solid-spin", () => solid(spin, { r: 0.9, g: 0.4, b: 0.1, a: 0.6 }), 1);
  add("solid-tiny-angle", () => solid({ position: move, rotation: keys(p(0, 0, 0.1), p(0, 0, 0.9)) }), 1);
  add("solid-thin", () => solid(spin, undefined, p(300, 1.5)), 1);
  add("image-integer", () => image(png, { position: keys(p(200, 150), p(229, 179)) }), 1);
  add("image-subpixel", () => image(png, { position: move }), 1);
  add("image-spin", () => image(opaque, spin), 1);
  add("image-up", () => image(opaque, { ...spin, scale: still(p(2.7, 2.7, 1)) }), 1);
  add("image-down", () => image(opaque, { ...spin, scale: still(p(0.6, 0.6, 1)) }), 1);
  add("image-half-control", () => image(opaque, { ...spin, scale: still(p(0.4, 0.4, 1)) }), 0);
  add("image-flip", () => image(png, { ...spin, scale: still(p(-1.2, 0.7, 1)) }), 1);
  add("image-opacity", () => image(png, spin, { opacity: keys(1, 0.2) }), 1);
  add("image-exif", () => image(rotated, spin), 1);
  add("svg-control", () => image(svg, spin), 0);
  add("mixed-blend", () => {
    solid({ position: still(p(320, 180)) }, { r: 0.6, g: 0.5, b: 0.3, a: 1 }, p(500, 300));
    solid(spin, { r: 0.9, g: 0.4, b: 0.1, a: 0.8 }, undefined, { blendMode: "multiply" });
    image(png, spin);
  }, 2);
  const speed = comp("speed", 1920, 1080);
  for (let i = 0; i < 8; i++) image(i % 2 ? opaque : png, {
    position: keys(p(300 + i * 150, 250 + (i % 3) * 200), p(420 + i * 150, 330 + (i % 3) * 200)),
    rotation: keys(p(0, 0, i * 20), p(0, 0, i * 20 + 40)), scale: still(p(1.6, 1.6, 1)),
  });
  await s().saveToFs();
  return { list: out, speed };
});

const gpuRaster = await page.evaluate(() => {
  const c = document.createElement("canvas"); c.width = c.height = 256;
  const x = c.getContext("2d"); x.setTransform(1, 0, 0, 1, 100.25, 100.25); x.fillRect(0, 0, 40, 40);
  return x.getImageData(100, 100, 1, 1).data[3] !== 144; // CPU 描画の角は 0.75 × 0.75
});
console.log("Canvas2D raster:", gpuRaster ? "gpu" : "cpu");

const run = (compId, frames, modes, compare) => page.evaluate(async ({ compId, frames, modes, compare }) => {
  const wg = await import("/src/runtime/compositor/WebGpuCompositor.ts");
  const { compositeExportFrame } = await import("/src/runtime/exportComposite.ts");
  const { resolve } = await import("/src/runtime/resolve.ts");
  const cap = await import("/src/runtime/compFrameCapture.ts");
  const s = window.__mafterEditorStore.getState();
  const comp = s.project.compositions.find((c) => c.id === compId);
  const b = comp.background;
  const bg = `rgba(${[b.r, b.g, b.b].map((v) => Math.round(v * 255))},${b.a})`;
  const g = globalThis;
  g.__mafterNativeCapture = false;
  const res = {};
  let ref = null;
  const edges = []; // フレームごとの縁マスク
  const { imageQuad, solidQuad } = await import("/src/runtime/compositor/gpuQuad.ts");
  const edgeMask = (layers, w, h) => {
    const mask = new Uint8Array(w * h);
    for (const l of layers) {
      const im = l.directImageCapture;
      const q = l.directSolidCapture ? solidQuad(l.directSolidCapture, w, h)
        : im ? imageQuad(im, im.image.clientWidth || im.image.naturalWidth, im.image.clientHeight || im.image.naturalHeight, w, h) : null;
      if (!q) continue;
      const [ux, uy, vx, vy, u0, v0] = q.uniforms;
      const ku = Math.hypot(ux, uy), kv = Math.hypot(vx, vy);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const u = ux * (x + 0.5) + uy * (y + 0.5) + u0, v = vx * (x + 0.5) + vy * (y + 0.5) + v0;
        const d = Math.min(u / ku, (1 - u) / ku, v / kv, (1 - v) / kv);
        if (Math.abs(d) < 1.5) mask[y * w + x] = 1;
      }
    }
    return mask;
  };
  for (const mode of modes) {
    g.__mafterGpuQuads = mode.endsWith("-on");
    g.__mafterWebGpuCompositor = mode.startsWith("webgpu");
    const ctx = await cap.createCompFrameCaptureContext(s.project, compId, s.getFs(), { textQuality: "precise" });
    const ms = [], shots = [];
    try {
      const draw = async (f) => {
        ctx.renderer.renderFrame(resolve(comp, f, { expressions: ctx.evaluator }), f);
        await ctx.renderer.flushRasterEffects();
        await Promise.all([...ctx.renderer.getRoot().querySelectorAll("img")].map((i) => i.decode()));
        const t0 = performance.now();
        const c = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg, {
          enableGpuCompositor: mode !== "cpu", cacheStaticLayerCaptures: true,
          directSolidCaptures: true, directImageCaptures: true, directVideoCaptures: true,
        });
        const px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        ms.push(performance.now() - t0);
        if (compare && mode === "cpu") edges.push(edgeMask(ctx.renderer.getExportLayers(), ctx.nw, ctx.nh));
        return px;
      };
      await draw(frames[0]);
      ms.length = 0; if (mode === "cpu") edges.length = 0;
      g.__mafterGpuQuadLayers = 0; g.__mafterGpuCompositorFrames = 0; wg.resetWebGpuCompositorStats();
      for (const f of frames) { const px = await draw(f); if (compare) shots.push(px); }
    } finally { ctx.dispose(); }
    ref ??= shots;
    let inner = 0, edge = 0, over = 0, sum = 0, ink = 0;
    shots.forEach((px, k) => {
      for (let i = 0; i < px.length; i += 4) {
        let m = 0;
        for (let c = 0; c < 4; c++) { const d = Math.abs(px[i + c] - ref[k][i + c]); sum += d; if (d > m) m = d; }
        if (edges[k][i >> 2]) edge = Math.max(edge, m); else inner = Math.max(inner, m);
        if (m > 3) over++;
        if (Math.abs(px[i] - px[0]) > 8 || Math.abs(px[i + 1] - px[1]) > 8) ink++;
      }
    });
    ms.sort((x, y) => x - y);
    const st = wg.getWebGpuCompositorStats();
    res[mode] = {
      inner, edge, over, ink, mean: +(sum / Math.max(1, shots.length * (shots[0]?.length ?? 1))).toFixed(4),
      medianMs: +ms[ms.length >> 1].toFixed(1), quads: g.__mafterGpuQuadLayers / frames.length,
      gpuFrames: mode.startsWith("webgpu") ? st.frames : g.__mafterGpuCompositorFrames, failures: st.failures,
    };
  }
  return res;
}, { compId, frames, modes, compare });

const MODES = ["cpu", "webgl2-off", "webgl2-on", "webgpu-off", "webgpu-on"];
const report = { when: new Date().toISOString(), args: ARGS, canvasRaster: gpuRaster ? "gpu" : "cpu", tolerance: { MAX_GPU_RASTER_EDGE, MAX_ABS, MAX_INNER_IMAGE, MAX_ROTATED_EDGE, MAX_MEAN }, cases: {} };
let fail = 0;
const check = (ok, label) => { if (!ok) { fail++; console.error(`  FAIL ${label}`); } };
for (const { name, id, quads } of cases.list) {
  const r = await run(id, [0, 9, 19], MODES, true);
  report.cases[name] = r;
  console.log(name.padEnd(17), MODES.slice(1).map((m) => `${m}: in=${r[m].inner} edge=${r[m].edge} over=${r[m].over} q=${r[m].quads}`).join(" | "));
  check(r.cpu.ink > 100, `${name}: 何も描かれていない`);
  for (const b of ["webgl2", "webgpu"]) {
    check(r[`${b}-off`].quads === 0 && r[`${b}-on`].quads === quads, `${name}/${b}: quad 数`);
    check(r[`${b}-on`].gpuFrames === 3, `${name}/${b}: 別 backend へ落ちた`);
    const rotated = /spin|angle|thin|-up|down|flip|opacity|exif|mixed/.test(name) && quads > 0;
    check(r[`${b}-on`].inner <= (/image|mixed/.test(name) ? MAX_INNER_IMAGE : MAX_ABS), `${name}/${b}: 内側の差`);
    check(r[`${b}-on`].edge <= (rotated ? MAX_ROTATED_EDGE : gpuRaster ? MAX_GPU_RASTER_EDGE : /image/.test(name) ? MAX_INNER_IMAGE : MAX_ABS), `${name}/${b}: 縁の差`);
    check(r[`${b}-on`].mean <= MAX_MEAN, `${name}/${b}: 許容差超え`);
  }
}
report.speed = await run(cases.speed, Array.from({ length: 8 }, (_, i) => i), MODES, false);
for (const m of MODES) console.log("speed 1080p×8", m.padEnd(11), report.speed[m].medianMs, "ms quads", report.speed[m].quads);

report.export = await page.evaluate(async (compId) => {
  const { exportComposition } = await import("/src/runtime/exporter.ts");
  const s = window.__mafterEditorStore.getState();
  const g = globalThis;
  g.__mafterWebGpuCompositor = false;
  const out = {}, shots = {};
  for (const on of [false, true]) {
    g.__mafterGpuQuads = on; g.__mafterGpuQuadLayers = 0;
    const t0 = performance.now();
    const r = await exportComposition(s.project, compId, s.getFs(), { range: [0, 8], fps: 30, scale: 1, format: "webm", alpha: false }, () => {});
    out[on ? "on" : "off"] = { format: r.format, ms: Math.round(performance.now() - t0), quads: g.__mafterGpuQuadLayers };
    const v = document.createElement("video"); v.muted = true; v.src = URL.createObjectURL(r.blob);
    await new Promise((ok, ng) => { v.onloadeddata = ok; v.onerror = () => ng(new Error("decode")); });
    const c = document.createElement("canvas"); c.width = v.videoWidth; c.height = v.videoHeight;
    const x = c.getContext("2d", { willReadFrequently: true });
    shots[on] = [];
    for (const f of [0, 4, 7]) {
      await new Promise((ok) => { v.onseeked = ok; v.currentTime = (f + 0.5) / 30; });
      x.drawImage(v, 0, 0); shots[on].push(x.getImageData(0, 0, c.width, c.height).data);
    }
  }
  const mean = (a, b) => { let t = 0; for (let i = 0; i < a.length; i++) t += Math.abs(a[i] - b[i]); return +(t / a.length).toFixed(4); };
  out.meanOnOff = Math.max(...shots.true.map((a, i) => mean(a, shots.false[i])));
  out.meanBetweenFrames = mean(shots.true[0], shots.true[2]);
  return out;
}, cases.speed);
console.log("export webm", JSON.stringify(report.export));
check(report.export.on.format === "webm" && report.export.on.quads === 64 && report.export.off.quads === 0, "書き出しで quad が使われていない");
check(report.export.meanOnOff <= MAX_MEAN && report.export.meanBetweenFrames > 1, "書き出しの画が違う");

writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
await browser.close();
if (fail) { console.error(`GPU QUADS FAIL — ${fail}`); process.exit(1); }
console.log("GPU QUADS PASS");
