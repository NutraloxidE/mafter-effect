// Issue #99 — Null 親付きテキスト + Optics Compensation の位置ずれ / parity 検査。
// 使い方: `npm run dev` 起動後 `node verify-parented-lens-parity.mjs`
//   MAFTER_TEST_URL（既定 https://localhost:5173/） / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
//   BENCH_HEADED=1 で画面ありの Chrome。
//
// 正解は「レンズ無しの同じ renderer の画」を MV の lens-distortion 式（このファイルに書き写し）で歪めたもの。
// 位置は ink の外接矩形（±1 comp px）で測る（重心は Draft/Precise のストローク差で動くため使わない）。
// GPU 文字経路の採用は __mafterGpuTextLayers / __mafterGpuTextRasters の増分で確認する。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const URL_ = process.env.MAFTER_TEST_URL ?? "https://localhost:5173/";
const W = 1280, H = 720;
/** 差（0..255）が 24 を超える画素の割合の上限（既存 verify-lens-parity と同じ・書き出し同士の比較）。 */
const MAX_BAD_RATIO = 0.0005;
/** 位置の許容差（comp px）。 */
const TOL = 1;

const browser = await chromium.launch({
  headless: process.env.BENCH_HEADED !== "1",
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
  args: process.platform === "linux" ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : [],
});
const page = await browser.newPage({ viewport: { width: 2200, height: 1400 }, ignoreHTTPSErrors: true });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(URL_);
await page.evaluate(() => indexedDB.deleteDatabase("mafter-effect-fs"));
await page.reload();
await page.waitForFunction(() => window.__mafterEditorStore?.getState().project);
await page.waitForTimeout(800);

let failed = false;
const report = (ok, label, detail = "") => {
  failed ||= !ok;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
await page.evaluate(() => { globalThis.__mafterGpuText = true; });
const saveShot = (name, buffer) => {
  if (!process.env.SHOT_DIR) return;
  mkdirSync(process.env.SHOT_DIR, { recursive: true });
  writeFileSync(join(process.env.SHOT_DIR, `${name}.png`), buffer);
};

// ---- fixture (store API) -------------------------------------------------
await page.evaluate(async ({ W, H }) => {
  const { saveViewerSettings } = await import("/src/editor/previewViewerStorage.ts");
  window.__PW = W; window.__PH = H;
  const s = () => window.__mafterEditorStore.getState();
  const still = (value) => ({ value, keyframes: [] });
  const linear = { type: "linear" };
  const p3 = (x, y, z = 0) => ({ x, y, z });
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const comp = s().addTimelineComp("parented-lens-parity", { width: W, height: H, fps: 30, duration: 60 });
  saveViewerSettings(comp, { zoomMode: "fit100", previewQuality: "precise" });
  s().setCurrentComp(comp);
  s().setCompBackground({ r: 0.05, g: 0.06, b: 0.09, a: 1 });
  let z = 1;
  const addSolid = (name, x, y, w, h, color, opacity = 1) => {
    const o = find(s().addSolid(name));
    s().updateObject(o.id, {
      zOrder: z++,
      opacity: still(opacity),
      transform: { ...o.transform, position: still(p3(x, y)) },
      components: [{ ...o.components[0], props: { ...o.components[0].props, color: still({ ...color, a: 1 }), size: still({ x: w, y: h, z: 0 }) } }],
    });
    return o.id;
  };
  addSolid("bg", 0, 0, W, H, { r: 0.05, g: 0.06, b: 0.09 });
  const null1 = s().addNullLayer("Null");
  const n1 = find(null1);
  s().updateObject(null1, {
    zOrder: z++,
    transform: { ...n1.transform, position: still(p3(815.852156057495, 462.3819301848049)), rotation: still(p3(0, 0, 0)), scale: still(p3(0.79, 0.79, 1)) },
  });
  const null2 = s().addNullLayer("NullParent");
  const n2 = find(null2);
  s().updateObject(null2, {
    zOrder: z++,
    transform: { ...n2.transform, position: still(p3(120, 90)), rotation: still(p3(0, 0, 25)), scale: still(p3(1.2, 0.9, 1)) },
  });
  const text = s().addText("Text");
  const t = find(text);
  const baseProps = { ...t.components[0].props };
  s().updateObject(text, {
    zOrder: 10,
    opacity: still(1),
    transform: { ...t.transform, position: still(p3(0, 0)), rotation: still(p3(0, 0, 0)), scale: still(p3(1, 1, 1)), anchor: still(p3(0, 0, 0)) },
    components: [{ ...t.components[0], props: {
      ...baseProps,
      text: still("Parented Lens"), size: still(56), font: still("Tinos"), weight: still(700),
      color: still({ r: 1, g: 1, b: 1, a: 1 }), align: still("left"), strokeWidth: still(0),
    } }],
  });
  const adj = s().addAdjustmentLayer("lens");
  s().updateObject(adj, { zOrder: 1000 });

  const setTransform = (patch) => {
    const o = find(text);
    s().updateObject(text, { transform: { ...o.transform, ...patch } });
  };
  const setTextProps = (patch) => {
    const o = find(text);
    s().updateObject(text, { components: [{ ...o.components[0], props: { ...o.components[0].props, ...patch } }] });
  };
  const setTextEffect = (fov) => {
    s().updateObject(text, {
      effects: fov === null ? [] : [{ id: "text-lens", type: "opticsCompensation", enabled: true,
        props: { fieldOfView: still(fov), reverse: false, centerX: still(0.5), centerY: still(0.5), quality: still(1) } }],
    });
  };
  const setAdjLens = (fov, opts = {}) => {
    s().updateObject(adj, {
      zOrder: opts.zOrder ?? 1000,
      effects: fov === null ? [] : [{ id: "lens", type: "opticsCompensation", enabled: true,
        props: { fieldOfView: still(fov), reverse: opts.reverse ?? false,
          centerX: still(opts.centerX ?? 0.5), centerY: still(opts.centerY ?? 0.5), quality: still(1) } }],
    });
    window.__mafterEditorStore.setState({ selectedObjectIds: [] });
  };
  const setParent = (parentId) => {
    s().updateObject(text, { parent: parentId });
    window.__mafterEditorStore.setState({ selectedObjectIds: [] });
  };
  const setFrame = (f) => { s().setFrame(f); window.__mafterEditorStore.setState({ selectedObjectIds: [] }); };
  window.__fx = {
    W, H, comp, text, null1, null2, adj,
    world: () => {
      const o = find(text);
      return { parent: o.parent, transform: o.transform };
    },
    // 親なし・同じ world 行列にするため world を直接指定
    parentedWorld: (opts = {}) => {
      setTextEffect(null);
      setTextProps({ align: still(opts.align ?? "left") });
      s().updateObject(text, { effects: [], parent: opts.parentId ?? null1 });
      const o = find(text);
      s().updateObject(text, {
        transform: {
          anchor: still(p3(...(opts.anchor ?? [0, 0, 0]))),
          position: still(p3(...(opts.position ?? [-889.429158, -513.388090, 0]))),
          rotation: still(p3(...(opts.rotation ?? [0, 0, 0]))),
          scale: still(p3(...(opts.scale ?? [1, 1, 1]))),
        },
      });
      void o;
    },
    reset: () => {
      setAdjLens(null);
      setTextEffect(null);
      s().updateObject(adj, { zOrder: 1000 });
      setTextProps({ align: still("left"), text: still("Parented Lens"), font: still("Tinos"), weight: still(700), size: still(56) });
      s().updateObject(text, { parent: null2, effects: [] });
      s().updateObject(null2, {
        transform: { ...find(null2).transform, position: still(p3(120, 90)), rotation: still(p3(0, 0, 25)), scale: still(p3(1.2, 0.9, 1)) },
      });
      s().updateObject(null1, {
        transform: { ...find(null1).transform, position: still(p3(815.852156057495, 462.3819301848049)), rotation: still(p3(0, 0, 0)), scale: still(p3(0.79, 0.79, 1)) },
      });
      // parent を先に null にする → null2 へ付け直す（KF は使わない即位セット）
      s().updateObject(text, {
        parent: null,
        transform: {
          anchor: still(p3(0, 0, 0)),
          position: still(p3(-889.429158, -513.388090, 0)),
          rotation: still(p3(0, 0, 0)),
          scale: still(p3(1, 1, 1)),
        },
      });
      window.__mafterEditorStore.setState({ selectedObjectIds: [] });
    },
    setParent, setFrame, setTextEffect, setAdjLens, setTextProps,
    setTransform,
    setParentPositionKeys: () => {
      s().updateObject(null1, {
        parent: null,
        transform: {
          ...find(null1).transform,
          position: { value: p3(815.852156057495, 462.3819301848049), keyframes: [
            { frame: 0, value: p3(815.852156057495, 462.3819301848049), easing: linear },
            { frame: 1, value: p3(855.852156057495, 462.3819301848049), easing: linear },
            { frame: 10, value: p3(815.852156057495, 462.3819301848049), easing: linear },
          ] },
        },
      });
    },
    resolveWorld: async (frame) => {
      const { resolve } = await import("/src/runtime/resolve.ts");
      const scene = resolve(s().project.compositions.find((c) => c.id === comp), frame, {});
      const o = scene.objects.find((x) => x.id === text);
      return o ? [...o.worldTransform] : null;
    },
    exportFrame: async (frame) => {
      const { createCompFrameCaptureContext, captureCompFramePng } = await import("/src/runtime/compFrameCapture.ts");
      const { project } = s();
      const ctx = await createCompFrameCaptureContext(project, comp, s().getFs(), { textQuality: "precise" });
      try {
        const png = await captureCompFramePng(ctx, project.compositions.find((c) => c.id === comp), frame, "rgb(13,15,23)");
        let binary = "";
        for (const byte of png) binary += String.fromCharCode(byte);
        return btoa(binary);
      } finally { ctx.dispose(); }
    },
    counters: () => ({
      gpuTextLayers: globalThis.__mafterGpuTextLayers ?? 0,
      gpuTextRasters: globalThis.__mafterGpuTextRasters ?? 0,
      canvases: [...document.querySelectorAll("[data-mafter-root] > div > canvas")].filter((c) => c.checkVisibility()).length,
    }),
  };
}, { W, H });

// ---- page 側の測定ヘルパ ------------------------------------------------
await page.evaluate(() => {
  window.__img = async (b64, cropW = window.__PW, cropH = window.__PH) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = cropW; c.height = cropH;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    // preview は表示倍率（CSS px = comp px × zoom）のことがあるので comp 解像度へ揃える。
    ctx.drawImage(img, 0, 0, cropW, cropH);
    return ctx.getImageData(0, 0, c.width, c.height);
  };
  /** 輝度しきい値で ink の外接矩形を返す（comp px、画像サイズと comp が違う場合は換算しない＝同寸前提）。 */
  window.__inkBox = async (b64, threshold = 90) => {
    const W = window.__PW, H = window.__PH;
    const I = await window.__img(b64, W, H);
    const d = I.data;
    let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, n = 0;
    for (let y = 0; y < I.height; y++) for (let x = 0; x < I.width; x++) {
      const i = (y * I.width + x) * 4;
      // 白い文字だけを拾う（Null 等の色付きプレビュー overlay を除外）。
      if (d[i] > threshold && d[i + 1] > threshold && d[i + 2] > threshold) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    return n ? { x0, y0, x1, y1, n, w: x1 - x0 + 1, h: y1 - y0 + 1 } : { n: 0, x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0 };
  };
  /** MV lens-distortion と同じ式の独立実装（アプリのコードは使わない）。source→target を歪めて返す。 */
  window.__warp = async ({ source, target, lens }) => {
    const W = window.__PW, H = window.__PH;
    const S = await window.__img(source);
    const G = await window.__img(target);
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
    const at = (ix, iy, c) => S.data[(Math.min(H - 1, Math.max(0, iy)) * W + Math.min(W - 1, Math.max(0, ix))) * 4 + c];
    let bad = 0, sum = 0, n = 0;
    const inkBox = { x0: 1e9, y0: 1e9, x1: -1, y1: -1, n: 0 };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const px = (x + 0.5 - lens.centerX * W) / axis / high, py = (y + 0.5 - lens.centerY * H) / axis / high;
      const r = Math.hypot(px, py);
      const k = r <= 1e-6 ? 1 : (reverse ? Math.tan(r * half) / Math.tan(half) : Math.atan(r * Math.tan(half)) / half) / r;
      const sx = lens.centerX * W + px * k * axis - 0.5, sy = lens.centerY * H + py * k * axis - 0.5;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      let worst = 0;
      let white = true;
      for (let c = 0; c < 3; c++) {
        const want = (at(x0, y0, c) * (1 - fx) + at(x0 + 1, y0, c) * fx) * (1 - fy)
          + (at(x0, y0 + 1, c) * (1 - fx) + at(x0 + 1, y0 + 1, c) * fx) * fy;
        if (want <= 90) white = false;
        worst = Math.max(worst, Math.abs(want - G.data[(y * W + x) * 4 + c]));
      }
      sum += worst;
      if (worst > 24) bad++;
      n++;
      if (white) { inkBox.n++; if (x < inkBox.x0) inkBox.x0 = x; if (x > inkBox.x1) inkBox.x1 = x; if (y < inkBox.y0) inkBox.y0 = y; if (y > inkBox.y1) inkBox.y1 = y; }
    }
    const warpBox = inkBox.n ? { ...inkBox, w: inkBox.x1 - inkBox.x0 + 1, h: inkBox.y1 - inkBox.y0 + 1 } : { n: 0, x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0 };
    return { bad: bad / n, mean: sum / n, warpBox };
  };
});

/** stage の実画面（DOM または調整 overlay を含む）。落ち着くまで待って 2 回同じなら返す。 */
const stageShot = async (name) => {
  let prev = null;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(350);
    const buf = await page.locator("[data-mafter-root]").screenshot();
    const b64 = buf.toString("base64");
    if (prev === b64) { saveShot(name, buf); return b64; }
    prev = b64;
  }
  saveShot(name, Buffer.from(prev, "base64"));
  return prev;
};
const inkPreview = async (name) => page.evaluate((b) => window.__inkBox(b), await stageShot(name));
const inkExport = async (frame = 0) => page.evaluate(async (f) => window.__inkBox(await window.__fx.exportFrame(f)), frame);
const exportFrame = () => page.evaluate(() => window.__fx.exportFrame(0));
const counters = () => page.evaluate(() => window.__fx.counters());
const boxDiff = (a, b) => Math.max(
  Math.abs(a.x0 - b.x0), Math.abs(a.y0 - b.y0), Math.abs(a.x1 - b.x1), Math.abs(a.y1 - b.y1),
);
const fmtBox = (b) => `[${b.x0},${b.y0},${b.x1},${b.y1}] n=${b.n}`;

// ---- 0. fixture / resolve 行列 ------------------------------------------------
await page.evaluate(() => window.__fx.reset());
await page.evaluate(() => {
  window.__fx.setParent(window.__fx.null1);
  window.__fx.setTransform({
    position: { value: { x: -889.429158, y: -513.38809, z: 0 }, keyframes: [] },
    rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
    scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] },
    anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
  });
});
const world0 = await page.evaluate(() => window.__fx.resolveWorld(0));
report(
  Math.abs(world0[12] - (815.852156057495 + 0.79 * -889.429158)) < 0.01
  && Math.abs(world0[13] - (462.3819301848049 + 0.79 * -513.38809)) < 0.01
  && Math.abs(world0[0] - 0.79) < 1e-6,
  "resolve: Null 親付きテキストの world 行列",
  `t=(${world0[12].toFixed(3)},${world0[13].toFixed(3)}) scale=${world0[0]}`,
);

// ---- 1. 調整レイヤー: parented FOV 0 / .01 / 50 / 110 reverse ---------------
await page.evaluate(() => window.__fx.setAdjLens(null));
const offPreviewB64 = await stageShot("parented-off-preview");
const offPreview = await page.evaluate((b) => window.__inkBox(b), offPreviewB64);
const offExportB64 = await exportFrame();
saveShot("parented-off-export", Buffer.from(offExportB64, "base64"));
const offExport = await page.evaluate((b) => window.__inkBox(b), offExportB64);
report(offPreview.n > 50, "基準: レンズ無しの文字が描かれている", `preview ${fmtBox(offPreview)} / export ${fmtBox(offExport)}`);

await page.evaluate(() => window.__fx.setAdjLens(0));
const c0 = await counters();
const fov0Preview = await inkPreview("parented-fov0-preview");
report(boxDiff(fov0Preview, offPreview) <= TOL && c0.canvases === 0,
  "調整 FOV=0 は恒等（DOM のまま・位置不変）", `diff=${boxDiff(fov0Preview, offPreview)}px canvases=${c0.canvases}`);

await page.evaluate(() => window.__fx.setAdjLens(0.01));
const c001 = await counters();
const p001 = await inkPreview("parented-fov001-preview");
const e001 = await inkExport();
report(boxDiff(p001, offPreview) <= TOL,
  "調整 FOV=0.01 プレビュー位置残差", `diff=${boxDiff(p001, offPreview)}px ${fmtBox(p001)}`);
report(boxDiff(e001, offExport) <= TOL,
  "調整 FOV=0.01 書き出し位置残差", `diff=${boxDiff(e001, offExport)}px ${fmtBox(e001)}`);
report(boxDiff(p001, e001) <= TOL,
  "調整 FOV=0.01 preview↔export 位置一致", `diff=${boxDiff(p001, e001)}px`);
if (c001.gpuTextLayers > c0.gpuTextLayers) {
  report(true, "GPU 文字経路の採用カウンタ（FOV=0.01 で増加）",
    `layers ${c0.gpuTextLayers}→${c001.gpuTextLayers} rasters ${c0.gpuTextRasters}→${c001.gpuTextRasters}`);
} else {
  console.log(`SKIP GPU 文字経路（この環境で未採用: layers ${c0.gpuTextLayers}→${c001.gpuTextLayers}）`);
}

for (const [name, lens] of [
  ["FOV 50", { fieldOfView: 50, reverse: false, centerX: 0.5, centerY: 0.5 }],
  ["FOV 110 reverse", { fieldOfView: 110, reverse: true, centerX: 0.5, centerY: 0.5 }],
  ["FOV 60 reverse 中心ずれ", { fieldOfView: 60, reverse: true, centerX: 0.3, centerY: 0.6 }],
]) {
  await page.evaluate((l) => window.__fx.setAdjLens(l.fieldOfView, l), lens);
  const prevB64 = await stageShot(`parented-${name.replace(/\s+/g, "_")}-preview`);
  const prevBox = await page.evaluate((b) => window.__inkBox(b), prevB64);
  const wrappedPreview = await page.evaluate(({ s, t, l }) => window.__warp({ source: s, target: t, lens: l }), { s: offPreviewB64, t: prevB64, l: lens });
  // preview は DOM(非 capture) と capture で AA が違うため、位置は warp 後 ink 矩形で比べる
  report(boxDiff(prevBox, wrappedPreview.warpBox) <= TOL,
    `調整 ${name} プレビュー warp 位置残差`, `diff=${boxDiff(prevBox, wrappedPreview.warpBox)}px ${fmtBox(prevBox)}`);
  const expB64 = await exportFrame();
  const expBox = await page.evaluate((b) => window.__inkBox(b), expB64);
  const wrappedExport = await page.evaluate(({ s, t, l }) => window.__warp({ source: s, target: t, lens: l }), { s: offExportB64, t: expB64, l: lens });
  report(boxDiff(expBox, wrappedExport.warpBox) <= TOL,
    `調整 ${name} 書き出し warp 位置残差`, `diff=${boxDiff(expBox, wrappedExport.warpBox)}px`);
  report(wrappedExport.bad <= MAX_BAD_RATIO,
    `調整 ${name} 書き出し画素 parity (<=${MAX_BAD_RATIO * 100}%)`,
    `bad=${(wrappedExport.bad * 100).toFixed(3)}% mean=${wrappedExport.mean.toFixed(2)}`);
  report(boxDiff(prevBox, expBox) <= TOL,
    `調整 ${name} preview↔export 位置一致`, `diff=${boxDiff(prevBox, expBox)}px`);
}

// ---- 2. 同じ world の unparented control -------------------------------------
await page.evaluate(() => window.__fx.setAdjLens(null));
const parentedOff = await inkPreview("parented-control-off");
await page.evaluate(() => {
  window.__fx.setParent(null);
  window.__fx.setTransform({
    position: { value: { x: 113.20312123749488, y: 56.80533908480487, z: 0 }, keyframes: [] },
    rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
    scale: { value: { x: 0.79, y: 0.79, z: 1 }, keyframes: [] },
    anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
  });
});
const unparentedOff = await inkPreview("unparented-control-off");
report(boxDiff(parentedOff, unparentedOff) <= TOL,
  "親付き ↔ 同じ world の親なし control（レンズ OFF）", `diff=${boxDiff(parentedOff, unparentedOff)}px`);
await page.evaluate(() => window.__fx.setAdjLens(0.01));
const unparented001 = await inkPreview("unparented-control-fov001");
report(boxDiff(unparented001, unparentedOff) <= TOL,
  "unparented control FOV=0.01 位置残差", `diff=${boxDiff(unparented001, unparentedOff)}px`);

// ---- 3. rotation + 非一様 scale + anchor -------------------------------------
await page.evaluate(() => {
  const s = () => window.__mafterEditorStore.getState();
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  window.__fx.setAdjLens(null);
  s().updateObject(window.__fx.null1, {
    transform: { ...find(window.__fx.null1).transform,
      position: { value: { x: 400, y: 200, z: 0 }, keyframes: [] },
      rotation: { value: { x: 0, y: 0, z: 30 }, keyframes: [] },
      scale: { value: { x: 1.5, y: 0.8, z: 1 }, keyframes: [] } },
  });
  s().updateObject(window.__fx.text, {
    parent: window.__fx.null1,
    transform: {
      anchor: { value: { x: 10, y: 5, z: 0 }, keyframes: [] },
      position: { value: { x: -180, y: -120, z: 0 }, keyframes: [] },
      rotation: { value: { x: 0, y: 0, z: 12 }, keyframes: [] },
      scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] },
    },
  });
  window.__mafterEditorStore.setState({ selectedObjectIds: [] });
});
const rotOff = await inkPreview("rot-off");
await page.evaluate(() => window.__fx.setAdjLens(0.01));
const rot001 = await inkPreview("rot-fov001");
report(boxDiff(rot001, rotOff) <= TOL,
  "回転＋非一様 scale＋anchor の親: FOV=0.01 位置残差", `diff=${boxDiff(rot001, rotOff)}px ${fmtBox(rot001)}`);
// 検出器の負のコントロール: 1px 動かしたら検出できる
await page.evaluate(() => {
  window.__fx.setAdjLens(null);
  window.__fx.setTransform({ position: { value: { x: -179, y: -120, z: 0 }, keyframes: [] } });
});
const shifted = await inkPreview("rot-shift1");
report(boxDiff(shifted, rotOff) >= 1,
  "負のコントロール: 1px 移動を検出器が検出", `diff=${boxDiff(shifted, rotOff)}px`);

// ---- 4. 2 段親 --------------------------------------------------------------
await page.evaluate(() => {
  const s = () => window.__mafterEditorStore.getState();
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const n1 = find(window.__fx.null1);
  s().updateObject(window.__fx.null1, { transform: { ...n1.transform, rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, scale: { value: { x: 0.79, y: 0.79, z: 1 }, keyframes: [] }, position: { value: { x: 815.852156057495, y: 462.3819301848049, z: 0 }, keyframes: [] } } });
  s().updateObject(window.__fx.null2, { parent: window.__fx.null1, transform: { ...find(window.__fx.null2).transform, position: { value: { x: 40, y: 20, z: 0 }, keyframes: [] }, rotation: { value: { x: 0, y: 0, z: 15 }, keyframes: [] }, scale: { value: { x: 1.1, y: 1.1, z: 1 }, keyframes: [] } } });
  s().updateObject(window.__fx.text, {
    parent: window.__fx.null2,
    transform: { anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, position: { value: { x: -400, y: -200, z: 0 }, keyframes: [] }, rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] } },
  });
  window.__mafterEditorStore.setState({ selectedObjectIds: [] });
});
const twoOff = await inkPreview("two-level-off");
await page.evaluate(() => window.__fx.setAdjLens(0.01));
const two001 = await inkPreview("two-level-fov001");
report(boxDiff(two001, twoOff) <= TOL,
  "2 段親（Null→Null→text）: FOV=0.01 位置残差", `diff=${boxDiff(two001, twoOff)}px`);

// ---- 5. 直接適用: center/right の負 local 原点が欠けない ---------------------
for (const align of ["center", "right"]) {
  await page.evaluate((a) => {
    window.__fx.setAdjLens(null);
    window.__fx.setParent(window.__fx.null1);
    const s = () => window.__mafterEditorStore.getState();
    const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
    const n1 = find(window.__fx.null1);
    s().updateObject(window.__fx.null1, { transform: { ...n1.transform, rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, scale: { value: { x: 0.79, y: 0.79, z: 1 }, keyframes: [] }, position: { value: { x: 815.852156057495, y: 462.3819301848049, z: 0 }, keyframes: [] } } });
    window.__fx.setTextProps({ align: { value: a, keyframes: [] }, text: { value: "Centered Direct Lens", keyframes: [] } });
    window.__fx.setTransform({
      anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
      position: { value: { x: -600, y: -400, z: 0 }, keyframes: [] },
      rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
      scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] },
    });
    window.__fx.setTextEffect(null);
    window.__mafterEditorStore.setState({ selectedObjectIds: [] });
  }, align);
  const dOff = await inkPreview(`direct-${align}-off`);
  await page.evaluate(() => window.__fx.setTextEffect(0.01));
  const d001 = await inkPreview(`direct-${align}-fov001`);
  report(boxDiff(d001, dOff) <= TOL && Math.abs(d001.n - dOff.n) / Math.max(1, dOff.n) < 0.15,
    `直接適用 ${align} 寄せ: FOV=0.01 で負 local 原点が欠けない`,
    `off ${fmtBox(dOff)} / fov.01 ${fmtBox(d001)} diff=${boxDiff(d001, dOff)}px`);
  await page.evaluate(() => window.__fx.setTextEffect(50));
  const d50 = await inkPreview(`direct-${align}-fov50`);
  report(d50.n > dOff.n * 0.6,
    `直接適用 ${align} 寄せ: FOV=50 でも ink が欠落しない`, `n=${d50.n} (off ${dOff.n})`);
}

// ---- 6. 親キーフレーム（f0/f1/f10）で古いフレームを出さない ------------------
await page.evaluate(() => {
  window.__fx.setAdjLens(null);
  window.__fx.setTextEffect(null);
  const s = () => window.__mafterEditorStore.getState();
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  s().updateObject(window.__fx.null2, { parent: null });
  window.__fx.setTextProps({ align: { value: "left", keyframes: [] }, text: { value: "Parented Lens", keyframes: [] } });
  s().updateObject(window.__fx.text, {
    parent: window.__fx.null1,
    transform: { anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, position: { value: { x: -889.429158, y: -513.38809, z: 0 }, keyframes: [] }, rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] } },
  });
  window.__fx.setParentPositionKeys();
  void find;
  window.__mafterEditorStore.setState({ selectedObjectIds: [] });
});
// f0: x=815.852, f1: x=855.852 (+40 comp px), f10: x=815.852
const frameBoxes = {};
for (const f of [0, 1, 10]) {
  await page.evaluate((frame) => window.__fx.setFrame(frame), f);
  frameBoxes[f] = { off: await inkPreview(`key-f${f}-off`) };
}
report(Math.abs((frameBoxes[1].off.x0 - frameBoxes[0].off.x0) - 40) <= TOL,
  "親キーフレーム f0→f1 の移動量（+40 comp px）", `dx=${frameBoxes[1].off.x0 - frameBoxes[0].off.x0}`);
report(boxDiff(frameBoxes[10].off, frameBoxes[0].off) <= TOL,
  "親キーフレーム f10 は f0 と同じ位置に戻る", `diff=${boxDiff(frameBoxes[10].off, frameBoxes[0].off)}px`);
await page.evaluate(() => window.__fx.setFrame(0));
await page.evaluate(() => window.__fx.setAdjLens(0.01));
const kf0on = await inkPreview("key-f0-fov001");
await page.evaluate(() => window.__fx.setFrame(1));
const kf1on = await inkPreview("key-f1-fov001");
report(boxDiff(kf0on, frameBoxes[0].off) <= TOL && boxDiff(kf1on, frameBoxes[1].off) <= TOL,
  "親キーフレーム + レンズ FOV=0.01: f0/f1 とも位置不変",
  `f0 diff=${boxDiff(kf0on, frameBoxes[0].off)}px f1 diff=${boxDiff(kf1on, frameBoxes[1].off)}px`);
await page.evaluate(() => window.__fx.setAdjLens(null));

// ---- 7. Draft プレビューでも位置が揃う -------------------------------------
await page.evaluate(() => {
  const s = () => window.__mafterEditorStore.getState();
  const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
  const n1 = find(window.__fx.null1);
  s().updateObject(window.__fx.null1, { transform: { ...n1.transform, position: { value: { x: 815.852156057495, y: 462.3819301848049, z: 0 }, keyframes: [] } } });
  s().updateObject(window.__fx.text, {
    parent: window.__fx.null1,
    transform: { anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, position: { value: { x: -889.429158, y: -513.38809, z: 0 }, keyframes: [] }, rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] }, scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] } },
  });
  s().setFrame(0);
  window.__fx.setAdjLens(null);
});
const draftBtn = page.getByRole("button", { name: "Best" });
if (await draftBtn.count() > 0) {
  await draftBtn.click(); // precise → draft
  await page.waitForTimeout(500);
}
const draftOff = await inkPreview("draft-off-preview");
await page.evaluate(() => window.__fx.setAdjLens(0.01));
const draft001 = await inkPreview("draft-fov001-preview");
report(boxDiff(draft001, draftOff) <= TOL,
  "Draft プレビュー: FOV=0.01 で位置不変（フォント読込後の再レイアウト込み）",
  `diff=${boxDiff(draft001, draftOff)}px off=${fmtBox(draftOff)} on=${fmtBox(draft001)}`);

if (errors.length) {
  failed = true;
  console.log("FAIL ページエラー:", errors.slice(0, 3).join(" | "));
}
await browser.close();
process.exit(failed ? 1 : 0);
