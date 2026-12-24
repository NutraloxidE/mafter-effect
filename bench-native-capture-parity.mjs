// #78 Phase 1 — HTML-in-Canvas native capture の A/B（parity・hit/fallback・capture 時間）。
//
// 同一 fixture・同一フレームを compFrameCapture（= compositeExportFrame を共有する RAM preview /
// precomp raster / bundle bake 経路）と exportComposition（png-seq）で、
//   A: globalThis.__mafterNativeCapture = false（従来 foreignObject）
//   B: 既定（対応ブラウザなら native）
// の 2 回撮り、per-channel abs 差・native hit 数・fallback 理由・所要時間を比較する。
// native を「使った」と言うには hit>0 が必要（負のコントロール: A では hit=0 であること）。
//
// 使い方: `npm run dev` 起動後 `node bench-native-capture-parity.mjs`
// 出力: bench-native-capture-parity.json

import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync } from "node:fs";

const PORT = process.env.VERIFY_PORT ?? "5173";
const APP_URL = `https://localhost:${PORT}/`;
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "bench-native-capture-parity.json");
const VIDEO_FIXTURE = join(HERE, "test", "fixtures", "packedDemuxFixture-webm.webm");
const FRAMES = [0, 7, 15];
const REPEAT = 3;

// fixture ごとの許容差と根拠（README 的に JSON にも残す）。
const TOLERANCE = {
  // 2D solid/text/opacity は同じ Skia ラスタライザ。差はテキスト AA / サブピクセル位置程度。
  static: { maxMean: 1.0, why: "same rasterizer; text AA only" },
  transparent: { maxMean: 1.0, why: "same rasterizer; straight alpha edges only" },
  blend: { maxMean: 1.0, why: "per-layer capture then identical Canvas2D blend" },
  threeD: { maxMean: 1.5, why: "perspective projection resampling differs at edges" },
  html: { maxMean: 2.0, why: "HTML comp shadow DOM; text AA" },
  filter: { maxMean: 2.0, why: "blur radius sampling differs slightly between paint paths" },
  nested: { maxMean: 1.0, why: "nested composite stays legacy; other layers native" },
  video: { maxMean: 3.0, why: "foreignObject inlines video as JPEG(q=0.92); native copies RGBA" },
};

// BENCH_HEADED=1 で通常（画面あり）Chrome。headless では描画更新の周期が実機と異なりうる。
const HEADED = process.env.BENCH_HEADED === "1";
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  headless: !HEADED,
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, ignoreHTTPSErrors: true });
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") pageErrors.push(m.text()); });
await page.route("**/__bench_fixture.webm", (route) => route.fulfill({ path: VIDEO_FIXTURE, contentType: "video/webm" }));
await page.goto(APP_URL, { waitUntil: "networkidle" });
await page.evaluate(() => indexedDB.deleteDatabase("mafter-effect-fs"));
await page.reload({ waitUntil: "networkidle" });
await page.waitForFunction(() => window.__mafterEditorStore?.getState().getFs, { timeout: 20000 });
const ev = (fn, ...a) => page.evaluate(fn, ...a);

const fixtures = await ev(async () => {
  const s = () => window.__mafterEditorStore.getState();
  const W = 640, H = 360, DUR = 30;
  const kf = (a, b) => ({ value: a, keyframes: [{ frame: 0, value: a, easing: { type: "linear" } }, { frame: 29, value: b, easing: { type: "linear" } }] });
  const solid = (name, color, size, z, pos, extra = {}) => {
    const id = s().addSolid(name);
    const props = { color: { value: color, keyframes: [] }, size: { value: size, keyframes: [] } };
    const patch = { zOrder: z, components: [{ type: "solid", props }], ...extra };
    if (pos) {
      const cur = s().project.compositions.find((c) => c.id === s().currentCompId).objects.find((o) => o.id === id);
      patch.transform = { ...cur.transform, position: pos.keyframes ? pos : { value: pos, keyframes: [] } };
    }
    s().updateObject(id, patch);
    return id;
  };
  const comp = (name, bg = { r: 0.06, g: 0.06, b: 0.1, a: 1 }) => {
    const id = s().addTimelineComp(name, { width: W, height: H, fps: 30, duration: DUR });
    s().setCurrentComp(id);
    s().setCompBackground(bg);
    return id;
  };
  const objOf = (id) => s().project.compositions.find((c) => c.id === s().currentCompId).objects.find((o) => o.id === id);
  const setEffectProp = (objId, effectId, key, prop) => {
    const o = objOf(objId);
    s().updateObject(objId, { effects: o.effects.map((e) => (e.id === effectId ? { ...e, props: { ...e.props, [key]: prop } } : e)) });
  };
  const out = {};

  out.static = comp("static");
  solid("A", { r: 0.9, g: 0.3, b: 0.2, a: 1 }, { x: 300, y: 180, z: 0 }, 1, kf({ x: 100, y: 120, z: 0 }, { x: 400, y: 200, z: 0 }));
  { const t = s().addText("Hello native"); s().updateObject(t, { zOrder: 2 }); }

  out.transparent = comp("transparent", null);
  solid("Half", { r: 0.2, g: 0.8, b: 0.9, a: 0.5 }, { x: 320, y: 200, z: 0 }, 1, { x: 320, y: 180, z: 0 }, { opacity: kf(1, 0.3) });
  { const t = s().addText("alpha"); s().updateObject(t, { zOrder: 2 }); }

  out.blend = comp("blend");
  solid("Base", { r: 0.8, g: 0.6, b: 0.2, a: 1 }, { x: 400, y: 260, z: 0 }, 1, { x: 300, y: 180, z: 0 });
  { const id = solid("Mul", { r: 0.2, g: 0.5, b: 0.9, a: 1 }, { x: 300, y: 200, z: 0 }, 2, kf({ x: 250, y: 160, z: 0 }, { x: 380, y: 200, z: 0 })); s().setBlendMode(id, "multiply"); }
  { const id = solid("Scr", { r: 0.9, g: 0.1, b: 0.4, a: 1 }, { x: 200, y: 150, z: 0 }, 3, { x: 350, y: 220, z: 0 }); s().setBlendMode(id, "screen"); }

  out.threeD = comp("threeD");
  solid("Back", { r: 0.3, g: 0.3, b: 0.35, a: 1 }, { x: W, y: H, z: 0 }, 0, { x: W / 2, y: H / 2, z: 0 });
  { const id = solid("Card", { r: 0.95, g: 0.85, b: 0.1, a: 1 }, { x: 300, y: 200, z: 0 }, 1, { x: 320, y: 180, z: 0 });
    s().setThreeD(id, true);
    s().updateObject(id, { transform: { ...s().project.compositions.find((c) => c.id === out.threeD).objects.find((o) => o.id === id).transform, rotation: kf({ x: 0, y: 0, z: 0 }, { x: 20, y: 50, z: 0 }) } }); }
  s().addCamera("Cam");

  out.filter = comp("filter");
  solid("Bg", { r: 0.1, g: 0.5, b: 0.3, a: 1 }, { x: W, y: H, z: 0 }, 0, { x: W / 2, y: H / 2, z: 0 });
  { const id = solid("Blurred", { r: 1, g: 1, b: 1, a: 1 }, { x: 200, y: 120, z: 0 }, 1, kf({ x: 200, y: 180, z: 0 }, { x: 440, y: 180, z: 0 })); const fx = s().addEffect(id, "blur"); setEffectProp(id, fx, "blurriness", kf(4, 16)); }
  { const adj = s().addAdjustmentLayer("Adj"); s().updateObject(adj, { zOrder: 5 }); s().addEffect(adj, "tint"); }

  out.html = comp("html");
  { const hc = await s().addHtmlComp("Card"); s().setCurrentComp(out.html); const inst = s().addHtmlInstance(hc);
    if (inst) s().updateObject(inst, { zOrder: 1, transform: { ...objOf(inst).transform, scale: { value: { x: 1 / 3, y: 1 / 3, z: 1 }, keyframes: [] } } }); }

  // nested: 子 comp に調整レイヤー（→ nested composite = legacy 経路）、親にも通常レイヤー + blend。
  const inner = comp("inner", null);
  solid("InnerSolid", { r: 0.9, g: 0.2, b: 0.6, a: 1 }, { x: 200, y: 200, z: 0 }, 1, kf({ x: 150, y: 180, z: 0 }, { x: 450, y: 180, z: 0 }));
  { const adj = s().addAdjustmentLayer("InnerAdj"); s().updateObject(adj, { zOrder: 5 }); s().addEffect(adj, "tint"); }
  out.nested = comp("nested");
  solid("OuterBg", { r: 0.2, g: 0.2, b: 0.6, a: 1 }, { x: W, y: H, z: 0 }, 0, { x: W / 2, y: H / 2, z: 0 });
  { const cl = s().addCompLayer(inner); if (cl) s().updateObject(cl, { zOrder: 1 }); }
  { const id = solid("Over", { r: 0.9, g: 0.9, b: 0.2, a: 1 }, { x: 160, y: 100, z: 0 }, 2, { x: 500, y: 80, z: 0 }); s().setBlendMode(id, "overlay"); }

  // video（seek 直後のフレーム）。packed fixture をそのまま通常 video として使う。
  try {
    const resp = await fetch("/__bench_fixture.webm");
    const file = new File([await resp.blob()], "bench.webm", { type: "video/webm" });
    const assetId = await s().importVideoAsset(file);
    if (assetId) {
      out.video = comp("video");
      const v = s().addVideoLayer(assetId, "Clip");
      if (v) s().updateObject(v, { zOrder: 1 });
      { const id = solid("OverVideo", { r: 1, g: 0.4, b: 0, a: 0.6 }, { x: 120, y: 120, z: 0 }, 2, { x: 520, y: 100, z: 0 }); s().setBlendMode(id, "screen"); }
    }
  } catch (e) { out.videoError = String(e); }

  await s().saveToFs();
  return out;
});
console.log("fixtures:", fixtures);

async function captureCompFrames(native, compId) {
  return ev(async (opts) => {
    globalThis.__mafterNativeCapture = opts.native ? undefined : false;
    const nc = await import("/src/runtime/nativeElementCapture.ts");
    nc.resetNativeCaptureStats();
    const s = window.__mafterEditorStore.getState();
    const cap = await import("/src/runtime/compFrameCapture.ts");
    const comp = s.project.compositions.find((c) => c.id === opts.compId);
    const ctx = await cap.createCompFrameCaptureContext(s.project, opts.compId, s.getFs(), { textQuality: "precise" });
    const dec = async (png) => {
      const bmp = await createImageBitmap(new Blob([png], { type: "image/png" }));
      const cv = document.createElement("canvas"); cv.width = bmp.width; cv.height = bmp.height;
      const g = cv.getContext("2d"); g.drawImage(bmp, 0, 0);
      return g.getImageData(0, 0, cv.width, cv.height).data;
    };
    const frames = {};
    const ms = [];
    try {
      // warm-up（probe・font・decoder）
      await cap.captureCompFramePng(ctx, comp, opts.frames[0]);
      nc.resetNativeCaptureStats();
      for (let r = 0; r < opts.repeat; r++) {
        for (const f of opts.frames) {
          const t0 = performance.now();
          const png = await cap.captureCompFramePng(ctx, comp, f);
          ms.push(performance.now() - t0);
          if (r === 0) {
            frames[f] = Array.from(await dec(png));
            if (f === opts.frames[1]) {
              let bin = ""; const u = new Uint8Array(png);
              for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
              frames.png = btoa(bin);
            }
          }
        }
      }
    } finally { ctx.dispose(); }
    return { frames, ms, stats: nc.getNativeCaptureStats() };
  }, { native, compId, frames: FRAMES, repeat: REPEAT });
}

async function exportPngSeq(native, compId) {
  return ev(async (opts) => {
    globalThis.__mafterNativeCapture = opts.native ? undefined : false;
    const nc = await import("/src/runtime/nativeElementCapture.ts");
    nc.resetNativeCaptureStats();
    const { exportComposition } = await import("/src/runtime/exporter.ts");
    const s = window.__mafterEditorStore.getState();
    const t0 = performance.now();
    await exportComposition(s.project, opts.compId, s.getFs(), {
      range: [0, 30], fps: 30, scale: 1, format: "png-seq", alpha: false, textRenderMode: "precise",
    }, () => {});
    return { ms: performance.now() - t0, stats: nc.getNativeCaptureStats() };
  }, { native, compId });
}

/** 空画像同士の diff=0 を合格にしないための内容量（不透明画素数・色数）。 */
function content(a) {
  let opaque = 0;
  const colors = new Set();
  for (let i = 0; i < a.length; i += 4) {
    if (a[i + 3] > 0) opaque++;
    if (i % 64 === 0) colors.add((a[i] << 16) | (a[i + 1] << 8) | a[i + 2]);
  }
  return { opaque, colors: colors.size };
}

function diff(a, b) {
  let maxAbs = 0, sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) { const d = Math.abs(a[i] - b[i]); if (d > maxAbs) maxAbs = d; sum += d; }
  return { maxAbs, mean: +(sum / len).toFixed(4), sizeMatch: a.length === b.length };
}
const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(2); };

const DUMP = process.env.BENCH_DUMP_DIR;
const report = { when: new Date().toISOString(), headed: HEADED, userAgent: await page.evaluate(() => navigator.userAgent), frames: FRAMES, repeat: REPEAT, fixtures: {}, pageErrors: [] };
let fail = 0;
for (const [name, compId] of Object.entries(fixtures)) {
  if (!TOLERANCE[name]) continue;
  const a = await captureCompFrames(false, compId);
  const b = await captureCompFrames(true, compId);
  const ea = await exportPngSeq(false, compId);
  const eb = await exportPngSeq(true, compId);
  if (DUMP) {
    writeFileSync(join(DUMP, `${name}-foreignObject.png`), Buffer.from(a.frames.png, "base64"));
    writeFileSync(join(DUMP, `${name}-native.png`), Buffer.from(b.frames.png, "base64"));
  }
  const perFrame = {};
  let worst = 0;
  let blank = false;
  for (const f of FRAMES) {
    perFrame[f] = { ...diff(a.frames[f], b.frames[f]), foreignObject: content(a.frames[f]), native: content(b.frames[f]) };
    worst = Math.max(worst, perFrame[f].mean);
    if (perFrame[f].native.colors < 2 || perFrame[f].foreignObject.colors < 2) blank = true;
  }
  const tol = TOLERANCE[name];
  const negOk = a.stats.hits === 0 && ea.stats.hits === 0;
  const ok = !blank && worst <= tol.maxMean && negOk && Object.values(perFrame).every((p) => p.sizeMatch);
  if (!ok) fail++;
  report.fixtures[name] = {
    ok, tolerance: tol, perFrame,
    compFrame: {
      foreignObjectMedianMs: median(a.ms), nativeMedianMs: median(b.ms),
      nativeStats: b.stats, negativeControlStats: a.stats,
      nativeCaptureMsAvg: b.stats.hits ? +(b.stats.captureMsTotal / b.stats.hits).toFixed(2) : null,
    },
    exportPngSeq30: { foreignObjectMs: +ea.ms.toFixed(1), nativeMs: +eb.ms.toFixed(1), nativeStats: eb.stats, negativeControlStats: ea.stats },
  };
  const hitRatio = (st) => { const fb = Object.values(st.fallbacks).reduce((x, y) => x + y, 0); return `${st.hits}/${st.hits + fb}`; };
  console.log(
    `${name.padEnd(12)} worstMean=${worst.toFixed(3)} (tol ${tol.maxMean}) colors=${perFrame[FRAMES[1]].native.colors} `
    + `frame fo=${median(a.ms)}ms native=${median(b.ms)}ms hits=${hitRatio(b.stats)} `
    + `| export30 fo=${ea.ms.toFixed(0)}ms native=${eb.ms.toFixed(0)}ms hits=${hitRatio(eb.stats)} `
    + `fallbacks=${JSON.stringify(eb.stats.fallbacks)} ${ok ? "OK" : "FAIL"}`,
  );
}
report.pageErrors = pageErrors.slice(0, 10);
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log("pageErrors:", pageErrors.length, pageErrors.slice(0, 3));
await browser.close();
if (fail === 0) console.log("\nNATIVE CAPTURE PARITY PASS");
else { console.error(`\nNATIVE CAPTURE PARITY FAIL — ${fail} fixture(s)`); process.exit(1); }
