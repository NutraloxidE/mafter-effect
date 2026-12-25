// §27.4.1 — 調整レイヤーの GPU filter（gpuFilters.ts）が CPU 経路（Canvas2DCompositor）と一致するかの検査。
// 使い方: `npm run dev` 起動後 `node bench-gpu-filter-parity.mjs`（VERIFY_URL で URL を変更可）。
// 最後に、わざと別の設定で描いた画を比べて、検査が差を検出できることも確かめる。

import { chromium } from "playwright";

const browser = await chromium.launch({
  headless: process.env.BENCH_HEADED !== "1",
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
});
const page = await browser.newPage({ ignoreHTTPSErrors: true });
await page.goto(process.env.VERIFY_URL ?? "https://localhost:5173/", { waitUntil: "networkidle" });

const rows = await page.evaluate(async () => {
  const { resolveEffectChain } = await import("/src/runtime/effectChain.ts");
  const { Canvas2DCompositor } = await import("/src/runtime/compositor/Canvas2DCompositor.ts");
  const { WebGl2Compositor } = await import("/src/runtime/compositor/WebGL2Compositor.ts");
  const W = 960, H = 540;
  const e = (type, props) => ({ type, enabled: true, props });
  const chroma = (amount, angle, mode = "rgb") => e("chromaSplit", { amount, angle, mode });
  const grad = (preset, amount, phase = 0) => e("gradientMap", { preset, amount, phase });
  const mosaic = (blockSize) => e("mosaicLite", { blockSize });
  const blur = (blurriness) => e("blur", { blurriness });
  const cases = {
    "chroma 8@30": [[chroma(8, 30)]],
    "chroma rb 3.7@-100": [[chroma(3.7, -100, "rb")]],
    "gradient cyber": [[grad("cyber", 0.28, 251)]],
    "gradient thermal": [[grad("thermal", 1)]],
    "mosaicLite 7": [[mosaic(7)]],
    "mosaicLite 64": [[mosaic(64)]],
    "blur 1.5": [[blur(1.5)]],
    "blur 6": [[blur(6)]],
    "blur 43": [[blur(43)]],
    "blur 125": [[blur(125)]],
    "mosaic(raster) → blur": [[e("mosaic", { blockSize: 12 }), blur(4)]],
    "3 layers": [[chroma(1.5, 0), grad("cyber", 0.28, 251)], [mosaic(10)], [blur(6)]],
  };
  const base = document.createElement("canvas");
  base.width = W; base.height = H;
  const x = base.getContext("2d");
  const g = x.createLinearGradient(60, 40, 800, 500);
  g.addColorStop(0, "#f33"); g.addColorStop(0.5, "#3fa"); g.addColorStop(1, "#24f");
  x.fillStyle = g; x.fillRect(60, 40, 760, 460);
  x.fillStyle = "rgba(255,255,255,0.6)"; x.beginPath(); x.arc(300, 260, 150, 0, 7); x.fill();
  x.fillStyle = "#fff"; x.font = "110px sans-serif"; x.fillText("Mafter 23", 330, 310);
  const over = document.createElement("canvas");
  over.width = W; over.height = H;
  const y = over.getContext("2d"); y.fillStyle = "rgba(255,200,0,0.8)"; y.fillRect(700, 90, 90, 300);

  const chainOf = (effects) => {
    const c = resolveEffectChain(effects, { width: W, height: H, frame: 0 }, "p");
    return {
      preFilterStr: c.preTokens.join(" "), preSvgFilters: c.preSvgFilters, preFilterEffects: c.preFilterEffects,
      postFilterStr: c.postTokens.join(" "), postSvgFilters: c.postSvgFilters, postFilterEffects: c.postFilterEffects,
      rasterChain: c.rasterChain, frame: 0,
      region: { fxLayerW: W, fxLayerH: H, fxMaxDisplaceScale: c.fxMaxDisplaceScale, fxUseBackdropDisplace: c.hasDisplacementFx },
    };
  };
  const pixels = async (compositor, draw, layers) => {
    draw(compositor, base);
    for (const l of layers) await compositor.applyAdjustment(chainOf(l), W, H);
    draw(compositor, over);
    const d = compositor.finish().getContext("2d").getImageData(0, 0, W, H).data;
    // 半透明の straight RGB は丸めが大きいので premultiplied で比べる。
    for (let i = 0; i < d.length; i += 4) for (let c = 0; c < 3; c++) d[i + c] = Math.round((d[i + c] * d[i + 3]) / 255);
    return d;
  };
  const cpu = (bg, layers) => pixels(new Canvas2DCompositor(W, H, bg), (c, s) => c.drawLayer(s, "normal"), layers);
  const gpu = (bg, layers) => pixels(new WebGl2Compositor(W, H, bg), (c, s) => c.drawLayerBlend(s, "normal"), layers);
  // chromaSplit の端数 px の列は Chrome の filter 領域の端処理に依存するため、別に数える。
  const diff = (a, b) => {
    let max = 0, edge = 0, sum = 0;
    for (let i = 0; i < a.length; i++) {
      const px = (i >> 2) % W, py = Math.floor((i >> 2) / W), v = Math.abs(a[i] - b[i]);
      sum += v;
      if (px < 10 || py < 10 || px >= W - 10 || py >= H - 10) edge = Math.max(edge, v);
      else max = Math.max(max, v);
    }
    return { max, edge, mean: +(sum / a.length).toFixed(3) };
  };
  const out = [];
  for (const [name, layers] of Object.entries(cases)) {
    for (const bg of ["#305070", "transparent"]) {
      out.push({ name, bg, ...diff(await cpu(bg, layers), await gpu(bg, layers)) });
    }
  }
  const control = diff(await cpu("#305070", [[blur(6)]]), await gpu("#305070", [[blur(7)]]));
  return { out, control };
});
await browser.close();

console.table(rows.out);
console.log("負のコントロール（blur 6 と 7）", rows.control);
const failed = rows.out.filter((r) => r.max > 8 || r.mean > 0.75);
const blind = rows.control.max <= 8;
if (failed.length || blind) {
  console.error("FAIL", failed, blind ? "差を検出できていない" : "");
  process.exit(1);
}
console.log("PASS");
