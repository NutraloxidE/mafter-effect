// §27.4.1 — 文字の GPU 描画（gpuText.ts）が従来の写し取りと同じ位置・太さ・色になるかの検査。
// 使い方: `npm run dev` 起動後 `node bench-gpu-text-parity.mjs`（VERIFY_URL で URL を変更可、BENCH_HEADED=1 で画面あり）。
//
// 縁の濃さは描き方ごとに違うので、1 画素ずつではなく 5x5 平均の差で見る。位置や太さが違えばここに出る。
// 負のコントロール: 1px ずらした画では同じ検査が落ちること。採用の証拠は出力に描いた文字レイヤ数。
import { chromium } from "playwright";

const MAX_BOX = 30;
// 回転も拡縮もない文字は、従来の写し取りでは字の縦位置が整数 px に丸められる。GPU は丸めないので最大 0.5px ずれる。
const MAX_BOX_SNAPPED = 55;
const limit = (r) => (/^(integer|move|below-blend)$/.test(r.name) ? MAX_BOX_SNAPPED : MAX_BOX);
const browser = await chromium.launch({
  headless: process.env.BENCH_HEADED !== "1",
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
});
const page = await browser.newPage({ ignoreHTTPSErrors: true });
await page.goto(process.env.VERIFY_URL ?? "https://localhost:5173/", { waitUntil: "networkidle" });
await page.evaluate(() => indexedDB.deleteDatabase("mafter-effect-fs"));
await page.reload({ waitUntil: "networkidle" });
await page.waitForFunction(() => window.__mafterEditorStore?.getState().getFs, { timeout: 20000 });

const rows = await page.evaluate(async () => {
  const { exportComposition } = await import("/src/runtime/exporter.ts");
  const s = () => window.__mafterEditorStore.getState();
  const objOf = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const still = (value) => ({ value, keyframes: [] });
  const keys = (a, b) => ({ value: a, keyframes: [
    { frame: 0, value: a, easing: { type: "linear" } }, { frame: 29, value: b, easing: { type: "linear" } }] });
  const p = (x, y, z = 0) => ({ x, y, z });
  const W = 960, H = 540;
  const text = (props, transform, patch = {}) => {
    const id = s().addText("T");
    const o = objOf(id);
    const c = o.components[0];
    const merged = { ...c.props };
    for (const [k, v] of Object.entries(props)) merged[k] = still(v);
    s().updateObject(id, { components: [{ ...c, props: merged }], transform: { ...o.transform, ...transform }, ...patch });
    return id;
  };
  const move = { position: keys(p(300.3, 200.7), p(420.9, 260.2)) };
  const spin = { ...move, rotation: keys(p(0, 0, 7), p(0, 0, 64)) };
  const tilt = { position: still(p(330, 240, -60)), rotation: keys(p(20, -50, 5), p(-10, 55, 20)) };
  const white = { text: "Mafter 文字 gjQ", size: 64, color: { r: 1, g: 1, b: 1, a: 1 } };
  const stroke = { ...white, strokeWidth: 6, strokeColor: { r: 0.9, g: 0.2, b: 0.4, a: 1 } };
  const cases = {
    integer: [1, () => text(white, { position: still(p(300, 200)) })],
    move: [1, () => text(white, move)],
    spin: [1, () => text(white, spin)],
    "scale-up": [1, () => text(white, { ...move, scale: keys(p(1, 1, 1), p(3.3, 3.3, 1)) })],
    "scale-down": [1, () => text({ ...white, size: 120 }, { ...spin, scale: still(p(0.3, 0.3, 1)) })],
    multiline: [1, () => text({ ...white, text: "一行目\nsecond line\n三", align: "center", leading: 70, tracking: 6 }, spin)],
    stroke: [1, () => text(stroke, spin)],
    "serif-italic": [1, () => text({ ...white, font: "serif", italic: true, weight: 700 }, spin)],
    opacity: [1, () => text(stroke, spin, { opacity: keys(1, 0.3) })],
    "3d": [1, () => text(white, tilt, { threeD: true })],
    "3d-camera": [1, () => { text(white, tilt, { threeD: true }); s().addCamera("C"); }],
    "blend-control": [0, () => text(white, spin, { blendMode: "screen" })],
    "below-blend": [1, () => { text(white, move); text({ ...white, text: "add" }, spin, { blendMode: "screen" }); }],
  };
  const NV = window.VideoFrame;
  const g = globalThis;
  const shots = async (compId, on) => {
    g.__mafterGpuText = on; g.__mafterGpuTextLayers = 0;
    const frames = [];
    window.VideoFrame = class extends NV {
      constructor(src, o) {
        super(src, o);
        const k = document.createElement("canvas"); k.width = W; k.height = H;
        const x = k.getContext("2d", { willReadFrequently: true });
        x.drawImage(src, 0, 0); frames.push(x.getImageData(0, 0, W, H).data);
      }
    };
    try {
      await exportComposition(s().project, compId, s().getFs(),
        { range: [6, 9], fps: 30, scale: 1, format: "webm", alpha: false, textRenderMode: "precise" }, () => {});
    } finally { window.VideoFrame = NV; }
    return { frames, layers: g.__mafterGpuTextLayers / frames.length };
  };
  const compare = (a, b, shift = 0) => {
    let box = 0, max = 0, ink = 0;
    const d = new Float32Array(W * H);
    for (let c = 0; c < 3; c++) {
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x, j = y * W + Math.min(W - 1, x + shift);
        d[i] = a[i * 4 + c] - b[j * 4 + c];
        max = Math.max(max, Math.abs(d[i]));
        if (Math.abs(a[i * 4 + c] - a[c]) > 40) ink++;
      }
      for (let y = 2; y < H - 2; y++) for (let x = 2; x < W - 2; x++) {
        let t = 0;
        for (let v = -2; v <= 2; v++) for (let u = -2; u <= 2; u++) t += d[(y + v) * W + x + u];
        box = Math.max(box, Math.abs(t) / 25);
      }
    }
    return { box: +box.toFixed(1), max, ink };
  };
  const out = [];
  for (const [name, [expected, build]] of Object.entries(cases)) {
    const id = s().addTimelineComp(name, { width: W, height: H, fps: 30, duration: 30 });
    s().setCurrentComp(id);
    s().setCompBackground({ r: 0.12, g: 0.1, b: 0.16, a: 1 });
    build();
    await s().saveToFs();
    const off = await shots(id, false), on = await shots(id, true);
    const r = off.frames.map((f, i) => compare(f, on.frames[i]));
    out.push({
      name, expected, layers: on.layers, offLayers: off.layers, ink: Math.min(...r.map((v) => v.ink)),
      box: Math.max(...r.map((v) => v.box)), max: Math.max(...r.map((v) => v.max)),
      shifted: compare(off.frames[0], on.frames[0], 1).box,
    });
  }
  return out;
});
await browser.close();

console.table(rows);
const failed = rows.filter((r) => r.box > limit(r) || r.layers !== r.expected || r.offLayers !== 0 || r.ink < 200);
const blind = rows.filter((r) => r.expected && r.shifted <= limit(r));
if (failed.length || blind.length) {
  console.error("FAIL", { failed: failed.map((r) => r.name), 検出できていない: blind.map((r) => r.name) });
  process.exit(1);
}
console.log("GPU TEXT PASS");
