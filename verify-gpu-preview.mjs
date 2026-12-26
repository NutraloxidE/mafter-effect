// §11.4c GPU プレビューの画が、従来の DOM 描画と一致するかの検査。同じフレームを 2 つの方式で描いて画面を比べる。
//
// 使い方: `npm run dev` 起動後 `BENCH_HEADED=1 node verify-gpu-preview.mjs [case,...]`
//   画面なしの Chrome は調整レイヤーの backdrop-filter を正しく描かないので、画面ありで動かす（Linux は xvfb-run -a を前に付ける）。
//   MAFTER_TEST_URL（既定 https://localhost:5173/） / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH / SHOT_DIR（画像の保存先）
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const URL_ = process.env.MAFTER_TEST_URL ?? "https://localhost:5173/";
const only = (process.argv[2] ?? "").split(",").filter(Boolean);
/** 3×3 で平均した後の差（0..255）が 24 を超える画素の割合の上限。縁の 1px 未満のずれは許す。 */
const MAX_BAD_RATIO = 0.01;

const headed = process.env.BENCH_HEADED === "1";
const browser = await chromium.launch({
  headless: !headed,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  args: process.platform === "linux"
    ? ["--ignore-gpu-blocklist", "--enable-gpu-rasterization", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : [],
});
const page = await browser.newPage({ viewport: { width: 2200, height: 1400 }, ignoreHTTPSErrors: true });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
// 速さの注意（Performance）は、この検査が画素を読み戻すために出る。描画の誤りではない。
page.on("console", (m) => {
  if (/WebGL|GL_INVALID/.test(m.text()) && !/OpenGL, Performance/.test(m.text())) errors.push(m.text());
});
await page.addInitScript(() => { window.__mafterGpuPreview = true; });
await page.goto(URL_);
await page.waitForFunction(() => window.__mafterEditorStore?.getState().project);
await page.waitForTimeout(1000);

const caseNames = await page.evaluate(async () => {
  const { saveViewerSettings } = await import("/src/editor/previewViewerStorage.ts");
  const s = () => window.__mafterEditorStore.getState();
  const still = (value) => ({ value, keyframes: [] });
  const vec = (x, y, z = 0) => ({ x, y, z });
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const patch = (id, { at, rot, scale, props, ...rest }) => {
    const o = find(id);
    const transform = { ...o.transform };
    if (at) transform.position = still(vec(...at));
    if (rot) transform.rotation = still(vec(...rot));
    if (scale) transform.scale = still(vec(scale, scale, 1));
    s().updateObject(id, {
      transform,
      ...(props ? { components: [{ ...o.components[0], props: { ...o.components[0].props, ...props } }] } : {}),
      ...rest,
    });
    return id;
  };
  let z = 1;
  const solid = (color, size, opts = {}) => patch(s().addSolid("s"), {
    zOrder: z++, props: { color: still({ a: 1, ...color }), size: still(vec(...size)) }, ...opts,
  });
  const text = (value, props = {}, opts = {}) => patch(s().addText("t"), {
    zOrder: z++, props: { text: still(value), size: still(110), color: still({ r: 1, g: 0.8, b: 0.2, a: 1 }), ...props }, ...opts,
  });
  const extruded = (value, props = {}, opts = {}) => text(value, {
    font: "'Noto Sans JP', sans-serif", weight: 700, geomEnabled: true, geomDepth: still(40), ...props,
  }, opts);
  const effect = (type, props = {}) => ({
    id: `fx-${type}-${z}`, type, enabled: true,
    props: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, typeof v === "number" || typeof v === "object" ? still(v) : v])),
  });
  const adjust = (effects, opts = {}) => patch(s().addAdjustmentLayer("a"), { zOrder: z++, effects, ...opts });
  /** 色と形がはっきり違う下地。 */
  const base = () => {
    solid({ r: 0.15, g: 0.2, b: 0.4 }, [1280, 720]);
    solid({ r: 0.9, g: 0.3, b: 0.3 }, [400, 300], { at: [100, 100], rot: [0, 0, 12] });
    solid({ r: 0.2, g: 0.8, b: 0.6 }, [500, 200], { at: [600, 380] });
    solid({ r: 0.95, g: 0.95, b: 0.95 }, [120, 500], { at: [980, 80], opacity: still(0.7) });
  };
  const comp = (name, draw) => {
    z = 1;
    const id = s().addTimelineComp(name, { width: 1280, height: 720, fps: 30, duration: 60 });
    // 等倍で比べる。縮小表示では GPU 側が縮小してから effect を掛けるので、縁が画素単位では一致しない。
    saveViewerSettings(id, { zoomMode: "fit100" });
    s().setCurrentComp(id);
    draw();
    return id;
  };
  const blends = ["multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light",
    "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"];
  let inner;
  window.__cases = {
    shapes: () => base(),
    text: () => {
      base();
      text("Draft 文字 Ag", {}, { at: [80, 60] });
      text("中央\n2行目", { align: "center", tracking: still(8), strokeWidth: still(4) }, { at: [700, 200], rot: [0, 0, -8] });
      text("小", { size: still(40) }, { at: [900, 500], scale: 3 });
    },
    text3d: () => {
      base();
      extruded("立体文字", {}, { at: [100, 150], rot: [20, 35, 5] });
      extruded("半透明", {}, { at: [650, 300], rot: [-20, -30, 0], opacity: still(0.5) });
      solid({ r: 0.2, g: 0.2, b: 0.9 }, [300, 80], { at: [300, 260], opacity: still(0.8) });
      extruded("上", {}, { at: [380, 200], rot: [0, 40, 0], blendMode: "screen" });
    },
    camera: () => {
      base();
      for (const [i, y] of [100, 350].entries()) {
        const a = solid({ r: 1, g: 0.6 - i * 0.4, b: 0.1 }, [300, 200], { at: [200 + i * 400, y, -200 * i], rot: [20, 40, 10] });
        s().setThreeD(a, true);
        const b = extruded(`奥${i}`, {}, { at: [650 - i * 300, y, 150 * i], rot: [0, -30, 0] });
        s().setThreeD(b, true);
      }
      s().addCamera("cam");
    },
    blend: () => {
      base();
      blends.forEach((blendMode, i) => solid({ r: 0.9, g: 0.5, b: 0.15 }, [200, 170], {
        at: [30 + (i % 5) * 245, 40 + Math.floor(i / 5) * 220], blendMode, opacity: still(i % 2 ? 1 : 0.6),
      }));
    },
    adjust: () => {
      base();
      text("調整の下", {}, { at: [200, 300] });
      adjust([effect("chromaSplit", { amount: 8, angle: 20 }), effect("gradientMap", { preset: "cyber", amount: 0.5 })]);
      adjust([effect("mosaicLite", { blockSize: 12 })], { opacity: still(0.5) });
      text("調整の上", {}, { at: [200, 480] });
    },
    glow: () => {
      base();
      adjust([effect("hyperGlow", { threshold: 0.5, radius: 24, intensity: 1.5 })]);
    },
    layerFx: () => {
      base();
      text("ぼかし", { size: still(130) }, { at: [80, 80], effects: [effect("blur", { blurriness: 6 })] });
      text("PIXEL STRETCH", {}, { at: [80, 300], effects: [effect("pixelStretch", { direction: "right", linePos: 0.4, length: 300 })] });
      text("GLITCH", { size: still(160) }, { at: [500, 480], effects: [effect("glitchSlice", { intensity: 0.8, maxShift: 60, sliceHeight: 20 })] });
      extruded("立体", {}, { at: [800, 100], rot: [0, 30, 0], effects: [effect("chromaSplit", { amount: 10, angle: 0 })] });
    },
    nested: () => {
      base();
      const at = [[60, 60, 0.45], [660, 300, 0.4]];
      for (const [x, y, scale] of at) {
        const id = s().addCompLayer(inner);
        patch(id, { zOrder: z++, at: [x, y], scale, rot: [0, 0, 6], opacity: still(0.9) });
      }
    },
  };
  inner = comp("inner", window.__cases.text3d);
  for (const [name, draw] of Object.entries(window.__cases)) comp(`case-${name}`, draw);
  return Object.keys(window.__cases);
});

/** 2 枚の PNG の「3×3 平均後の差が大きい画素の割合」と平均差。 */
const compare = (a, b) => page.evaluate(async ([a, b]) => {
  const read = async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.filter = "none";
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, c.width, c.height);
  };
  const [p, q] = await Promise.all([read(a), read(b)]);
  const { width: w, height: h } = p;
  let bad = 0, sum = 0, n = 0;
  for (let y = 3; y < h - 3; y++) for (let x = 3; x < w - 3; x++) {
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      let d = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const i = ((y + dy) * w + x + dx) * 4 + c;
        d += p.data[i] - q.data[i];
      }
      worst = Math.max(worst, Math.abs(d / 9));
    }
    sum += worst;
    n++;
    if (worst > 24) bad++;
  }
  return { bad: bad / n, mean: sum / n };
}, [a, b]);

const stage = page.getByTestId("preview-canvas-root").locator("..");
let failed = false;
const domShots = {};
for (const name of caseNames) {
  if (only.length && !only.includes(name)) continue;
  await page.evaluate((name) => {
    const s = window.__mafterEditorStore.getState();
    s.setCurrentComp(s.project.compositions.find((c) => c.name === `case-${name}`).id);
    window.__mafterEditorStore.setState({ selectedObjectIds: [] });
  }, name);
  await page.waitForTimeout(1200);
  const shoot = async (mode) => {
    await page.evaluate((mode) => { window.__mafterGpuPreview = mode; }, mode);
    // 2 回目は、フォントなどの読み込みとレイアウトが済んだ状態で描き直すため。
    for (let i = 0; i < 2; i++) {
      await page.evaluate(() => window.__mafterEditorStore.setState((s) => ({ projectRevision: s.projectRevision + 1 })));
      await page.waitForTimeout(700);
    }
    const used = await page.getByTestId("gpu-preview").count() > 0;
    const png = await stage.screenshot();
    if (process.env.SHOT_DIR) {
      mkdirSync(process.env.SHOT_DIR, { recursive: true });
      writeFileSync(join(process.env.SHOT_DIR, `${name}-${mode === "always" ? "gpu" : "dom"}.png`), png);
    }
    return { used, png: png.toString("base64") };
  };
  const dom = await shoot(false);
  const gpu = await shoot("always");
  const { bad, mean } = await compare(dom.png, gpu.png);
  const ok = !dom.used && gpu.used && bad <= MAX_BAD_RATIO;
  failed ||= !ok;
  domShots[name] = dom.png;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: 差の大きい画素 ${(bad * 100).toFixed(3)}% / 平均差 ${mean.toFixed(2)}${gpu.used ? "" : "（GPU で描かれていない）"}`);
}
// 検査が差を検出できることの確認。別の場面の画どうしは不合格になるはず。
const [first, second] = Object.values(domShots);
if (second && (await compare(first, second)).bad <= MAX_BAD_RATIO) {
  failed = true;
  console.log("FAIL 検査自体: 別の場面を比べても差が出ない");
}
if (errors.length) {
  failed = true;
  console.log("FAIL エラー:", [...new Set(errors)].slice(0, 5).join(" | "));
}
await browser.close();
process.exit(failed ? 1 : 0);
