// §27.3 opticsCompensation — プレビューと書き出しの画が、MV の lens-distortion.wgsl と一致するかの検査。
// 正解は「effect なしの画」を shader と同じ式・線形補間で歪めたもの（式は下に書き写してあり、アプリの実装は使わない）。
//
// 使い方: `npm run dev` 起動後 `node verify-lens-parity.mjs`
//   MAFTER_TEST_URL（既定 https://localhost:5173/） / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH / SHOT_DIR（画像の保存先）
//   BENCH_HEADED=1 で画面ありの Chrome を使う。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const URL_ = process.env.MAFTER_TEST_URL ?? "https://localhost:5173/";
const W = 1280, H = 720;
/** 差（0..255）が 24 を超える画素の割合の上限。8bit の丸めと縁の丸めだけを許す。 */
const MAX_BAD_RATIO = 0.0005;

const browser = await chromium.launch({
  headless: process.env.BENCH_HEADED !== "1",
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  args: process.platform === "linux" ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : [],
});
const page = await browser.newPage({ viewport: { width: 2200, height: 1400 }, ignoreHTTPSErrors: true });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(URL_);
await page.waitForFunction(() => window.__mafterEditorStore?.getState().project);
await page.waitForTimeout(800);

await page.evaluate(async ({ W, H }) => {
  const { saveViewerSettings } = await import("/src/editor/previewViewerStorage.ts");
  const s = () => window.__mafterEditorStore.getState();
  const still = (value) => ({ value, keyframes: [] });
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  let z = 1;
  const place = (id, x, y, props) => {
    const o = find(id);
    s().updateObject(id, {
      zOrder: z++,
      transform: { ...o.transform, position: still({ x, y, z: 0 }) },
      components: [{ ...o.components[0], props: { ...o.components[0].props, ...props } }],
    });
  };
  const solid = (r, g, b, w, h, x, y) => place(s().addSolid("s"), x, y, {
    color: still({ r, g, b, a: 1 }), size: still({ x: w, y: h, z: 0 }),
  });
  const comp = s().addTimelineComp("lens-parity", { width: W, height: H, fps: 30, duration: 60 });
  saveViewerSettings(comp, { zoomMode: "fit100" });
  s().setCurrentComp(comp);
  solid(0.08, 0.09, 0.12, W, H, 0, 0);
  for (let i = 0; i < 9; i++) solid(0.9, 0.9, 0.95, W, 6, 0, i * 88 + 6);
  for (let i = 0; i < 15; i++) solid(0.3, 0.7, 1, 6, H, i * 88 + 6, 0);
  place(s().addText("t"), 30, 250, { text: still("アタイプビート"), size: still(170), color: still({ r: 1, g: 1, b: 1, a: 1 }) });
  const lens = s().addAdjustmentLayer("lens");
  window.__setLens = (props) => {
    s().updateObject(lens, {
      zOrder: 1000,
      effects: props ? [{
        id: "lens", type: "opticsCompensation", enabled: true,
        props: { ...props, fieldOfView: still(props.fieldOfView), centerX: still(props.centerX), centerY: still(props.centerY) },
      }] : [],
    });
    window.__mafterEditorStore.setState({ selectedObjectIds: [] });
  };
  window.__exportFrame = async () => {
    const { createCompFrameCaptureContext, captureCompFramePng } = await import("/src/runtime/compFrameCapture.ts");
    const { project } = s();
    const ctx = await createCompFrameCaptureContext(project, comp, s().getFs(), { textQuality: "precise" });
    try {
      const png = await captureCompFramePng(ctx, project.compositions.find((c) => c.id === comp), 0);
      let binary = "";
      for (const byte of png) binary += String.fromCharCode(byte);
      return btoa(binary);
    } finally { ctx.dispose(); }
  };
}, { W, H });

/** 元の画・レンズの設定・検査する画から、正解との差を求める。 */
const compare = (source, lens, actual) => page.evaluate(async ({ source, lens, actual, W, H }) => {
  const read = async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, W, H).data;
  };
  const [src, got] = [await read(source), await read(actual)];
  // lens-distortion.wgsl の fs() の書き写し（FOV 170 度まで・横基準）。
  const axis = W / 2;
  const half = (Math.abs(lens.fieldOfView) * Math.PI) / 360;
  const reverse = lens.reverse !== lens.fieldOfView < 0;
  const corner = Math.hypot(Math.max(lens.centerX, 1 - lens.centerX) * W, Math.max(lens.centerY, 1 - lens.centerY) * H) / axis;
  const limit = 1 - 0.002 * Math.min(1, half);
  let low = 1;
  let high = Math.max((reverse ? Math.max(1, corner * half / 1.5 + 1) : Math.tan(half) / half) / limit, 1);
  for (let i = 0; i < 24; i++) {
    const zoom = (low + high) / 2, r = corner / zoom;
    const safe = reverse
      ? r * half < 1.5707962 && Math.tan(r * half) / (Math.tan(half) * corner) <= limit
      : Math.tan(half) / (half * zoom) <= limit;
    if (safe) high = zoom; else low = zoom;
  }
  let bad = 0, sum = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const px = (x + 0.5 - lens.centerX * W) / axis / high, py = (y + 0.5 - lens.centerY * H) / axis / high;
    const r = Math.hypot(px, py);
    const k = r <= 1e-6 ? 1 : (reverse ? Math.tan(r * half) / Math.tan(half) : Math.atan(r * Math.tan(half)) / half) / r;
    const sx = lens.centerX * W + px * k * axis - 0.5, sy = lens.centerY * H + py * k * axis - 0.5;
    const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
    const at = (ix, iy, c) => src[(Math.min(H - 1, Math.max(0, iy)) * W + Math.min(W - 1, Math.max(0, ix))) * 4 + c];
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      const want = (at(x0, y0, c) * (1 - fx) + at(x0 + 1, y0, c) * fx) * (1 - fy)
        + (at(x0, y0 + 1, c) * (1 - fx) + at(x0 + 1, y0 + 1, c) * fx) * fy;
      worst = Math.max(worst, Math.abs(want - got[(y * W + x) * 4 + c]));
    }
    sum += worst;
    if (worst > 24) bad++;
  }
  return { bad: bad / (W * H), mean: sum / (W * H) };
}, { source, lens, actual, W, H });

/** プレビューに出ている画。画面の端数位置でぼけないよう、出している canvas の画素を読む。 */
const shoot = async (name) => {
  await page.waitForTimeout(900);
  const png = Buffer.from(await page.evaluate(() => {
    const shown = [...document.querySelectorAll("[data-mafter-root] > div > canvas")].filter((c) => c.checkVisibility());
    if (shown.length !== 1) throw new Error(`レンズの画が 1 枚ではない: ${shown.length}`);
    return shown[0].toDataURL("image/png").split(",")[1];
  }), "base64");
  if (process.env.SHOT_DIR) {
    mkdirSync(process.env.SHOT_DIR, { recursive: true });
    writeFileSync(join(process.env.SHOT_DIR, `${name}.png`), png);
  }
  return png.toString("base64");
};
let failed = false;
const report = (ok, label, { bad, mean }) => {
  failed ||= !ok;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: 差の大きい画素 ${(bad * 100).toFixed(3)}% / 平均差 ${mean.toFixed(2)}`);
};

const plain = await page.evaluate(() => window.__exportFrame());
const cases = {
  "FOV 110 reverse": { fieldOfView: 110, reverse: true, centerX: 0.5, centerY: 0.5 },
  "FOV 110": { fieldOfView: 110, reverse: false, centerX: 0.5, centerY: 0.5 },
  "FOV 60 reverse 中心ずれ": { fieldOfView: 60, reverse: true, centerX: 0.3, centerY: 0.6 },
};
for (const [i, [name, lens]] of Object.entries(cases).entries()) {
  await page.evaluate((lens) => window.__setLens(lens), lens);
  const preview = await compare(plain, lens, await shoot(`lens-${i}`));
  report(preview.bad <= MAX_BAD_RATIO, `${name} プレビュー`, preview);
  const exported = await compare(plain, lens, await page.evaluate(() => window.__exportFrame()));
  report(exported.bad <= MAX_BAD_RATIO, `${name} 書き出し`, exported);
}
// 検査が粗い画を検出できることの確認。SVG filter（最近傍）で描かせると不合格になるはず。
await page.evaluate(() => { globalThis.__mafterGpuFilters = false; });
const first = Object.values(cases)[0];
await page.evaluate((lens) => window.__setLens(lens), { ...first });
const coarse = await compare(plain, first, await shoot("coarse"));
report(coarse.bad > MAX_BAD_RATIO, "検査自体（SVG filter の画を不合格にできる）", coarse);
if (errors.length) { failed = true; console.log("FAIL エラー:", errors.slice(0, 3).join(" | ")); }
await browser.close();
process.exit(failed ? 1 : 0);
