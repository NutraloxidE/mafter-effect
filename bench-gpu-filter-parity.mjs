// §27.4.1 — 調整レイヤーの GPU filter（gpuFilters.ts）が CPU 経路（Canvas2DCompositor）と一致するかの検査。
// 使い方: `npm run dev` 起動後 `node bench-gpu-filter-parity.mjs [名前の一部,...]`
//   VERIFY_URL で URL を変更可。SHOT_DIR を付けると、左に従来、右に GPU を並べた画を保存する。
// 最後に、わざと別の設定で描いた画を比べて、検査が差を検出できることも確かめる。

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const browser = await chromium.launch({
  headless: process.env.BENCH_HEADED !== "1",
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
});
const page = await browser.newPage({ ignoreHTTPSErrors: true });
await page.goto(process.env.VERIFY_URL ?? "https://localhost:5173/", { waitUntil: "networkidle" });

const rows = await page.evaluate(async ({ only, wantShots }) => {
  const { resolveEffectChain } = await import("/src/runtime/effectChain.ts");
  const { Canvas2DCompositor } = await import("/src/runtime/compositor/Canvas2DCompositor.ts");
  const { WebGl2Compositor } = await import("/src/runtime/compositor/WebGL2Compositor.ts");
  const W = 960, H = 540;
  const e = (type, props) => ({ type, enabled: true, props });
  const chroma = (amount, angle, mode = "rgb") => e("chromaSplit", { amount, angle, mode });
  const grad = (preset, amount, phase = 0) => e("gradientMap", { preset, amount, phase });
  const mosaic = (blockSize) => e("mosaicLite", { blockSize });
  const blur = (blurriness) => e("blur", { blurriness });
  const warp = { mean: 2.5, bad: 0.03 };
  // SVG 版は noise をずらすと端に無変位の帯が出て画が裂ける。GPU 版には出ないので、その分だけ差が大きい。
  const panned = { mean: 7, bad: 0.07 };
  // [調整レイヤーの列, 上限]。上限の無いものは画素まで合う effect（max 8 / mean 0.75）。
  const cases = {
    "chroma 8@30": [[[chroma(8, 30)]]],
    "chroma rb 3.7@-100": [[[chroma(3.7, -100, "rb")]]],
    "gradient cyber": [[[grad("cyber", 0.28, 251)]]],
    "gradient thermal": [[[grad("thermal", 1)]]],
    "mosaicLite 7": [[[mosaic(7)]]],
    "mosaicLite 64": [[[mosaic(64)]]],
    "mosaicLite 180": [[[mosaic(180)]], { mean: 1.5, bad: 0.03 }],
    "blur 1.5": [[[blur(1.5)]]],
    "blur 6": [[[blur(6)]]],
    "blur 43": [[[blur(43)]]],
    "blur 125": [[[blur(125)]], { mean: 1, bad: 0.001 }],
    "mosaic(raster) → blur": [[[e("mosaic", { blockSize: 12 }), blur(4)]]],
    "3 layers": [[[chroma(1.5, 0), grad("cyber", 0.28, 251)], [mosaic(10)], [blur(6)]]],
    "tint": [[[e("tint", { mapBlack: { r: 0.1, g: 0, b: 0.4, a: 1 }, mapWhite: { r: 1, g: 0.9, b: 0.3, a: 1 }, amount: 0.7 })]]],
    "posterize": [[[e("posterize", { levels: 5 })]], { mean: 0.75, bad: 0.01 }],
    "scanlines": [[[e("scanlines", { lineHeight: 6, phase: 0 })]]],
    "hyperGlow": [[[e("hyperGlow", { threshold: 0.4, radius: 24, intensity: 1.5 })]]],
    "noiseGrain": [[[e("noiseGrain", { amount: 0.5, size: 3, seed: 7000 })]], { mean: 3, bad: 0.02 }],
    "wave": [[[e("wave", { amplitude: 20, wavelength: 120, phase: 40 })]], warp],
    "ripple": [[[e("ripple", { radius: 300, amplitude: 20, frequency: 4 })]], warp],
    "turbulentDisplace": [[[e("turbulentDisplace", { amount: 80, size: 120, complexity: 3, randomSeed: 5 })]], warp],
    "turbulentDisplace pan": [[[e("turbulentDisplace", { amount: 80, size: 120, evolution: 200 })]], panned],
    "fastWave": [[[e("fastWave", { amplitude: 30, wavelength: 90, phase: 100 })]], warp],
    "fastRipple": [[[e("fastRipple", { radius: 300, amplitude: 25, frequency: 4, centerX: 0.3 })]], panned],
    "fastTurbulent": [[[e("fastTurbulentDisplace", { amount: 80, size: 120, randomSeed: 5 })]], warp],
    "lens 110": [[[e("opticsCompensation", { fieldOfView: 110, reverse: true })]], warp],
    "lens -251.77": [[[e("opticsCompensation", { fieldOfView: -251.77, reverse: true })]], warp],
    "lens 60 vertical": [[[e("opticsCompensation", { fieldOfView: 60, orientation: "vertical", centerX: 0.3 })]], warp],
    "linearWipe": [[[e("linearWipe", { completion: 0.4, angle: 30, feather: 0 })]], { mean: 1, bad: 0.01 }],
    "linearWipe feather": [[[e("linearWipe", { completion: 0.4, angle: 30, feather: 40 })]], { mean: 3, bad: 0.02 }],
    "angularWipe": [[[e("angularWipe", { completion: 0.3, startAngle: 20 })]], { mean: 1, bad: 0.01 }],
    "angularWipe 0.7 feather": [[[e("angularWipe", { completion: 0.7, startAngle: 20, feather: 20 })]], { mean: 3, bad: 0.02 }],
    "dither ordered": [[[e("ditherDissolve", { completion: 0.4 })]], { mean: 1, bad: 0.01 }],
    "dither blueNoise": [[[e("ditherDissolve", { completion: 0.4, pattern: "blueNoise" })]], { mean: 1, bad: 0.01 }],
    "pixelSortLite": [[[e("pixelSortLite", { angle: 90 })]], warp],
    "glitchSlice": [[[e("glitchSlice", { intensity: 0.8, maxShift: 60 })]], warp],
    "pixelStretch": [[[e("pixelStretch", { linePos: 0.4, length: 300 })]], warp],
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
  const cpu = (bg, layers) => {
    globalThis.__mafterGpuFilters = false;
    return pixels(new Canvas2DCompositor(W, H, bg), (c, s) => c.drawLayer(s, "normal"), layers);
  };
  const gpu = (bg, layers) => {
    globalThis.__mafterGpuFilters = true;
    return pixels(new WebGl2Compositor(W, H, bg), (c, s) => c.drawLayerBlend(s, "normal"), layers);
  };
  // chromaSplit の端数 px の列は Chrome の filter 領域の端処理に依存するため、別に数える。
  const diff = (a, b) => {
    let max = 0, edge = 0, sum = 0, bad = 0;
    for (let i = 0; i < a.length; i++) {
      const px = (i >> 2) % W, py = Math.floor((i >> 2) / W), v = Math.abs(a[i] - b[i]);
      sum += v;
      if (px < 10 || py < 10 || px >= W - 10 || py >= H - 10) edge = Math.max(edge, v);
      else max = Math.max(max, v);
    }
    // 3×3 平均後の差が 24 を超える画素の割合。縁の 1px 未満のずれを数えないため。
    for (let py = 1; py < H - 1; py++) for (let px = 1; px < W - 1; px++) {
      let worst = 0;
      for (let c = 0; c < 4; c++) {
        let d = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) d += a[((py + dy) * W + px + dx) * 4 + c] - b[((py + dy) * W + px + dx) * 4 + c];
        worst = Math.max(worst, Math.abs(d / 9));
      }
      if (worst > 24) bad++;
    }
    return { max, edge, mean: +(sum / a.length).toFixed(3), bad: +(bad / W / H).toFixed(4) };
  };
  const out = [];
  const shots = [];
  for (const [name, [layers, limit]] of Object.entries(cases)) {
    if (only.length && !only.some((o) => name.includes(o))) continue;
    for (const bg of ["#305070", "transparent"]) {
      const a = await cpu(bg, layers), b = await gpu(bg, layers);
      const d = diff(a, b);
      out.push({ name, bg, ...d, ok: limit ? d.mean <= limit.mean && d.bad <= limit.bad : d.max <= 8 && d.mean <= 0.75 });
      if (wantShots && bg !== "transparent") {
        const c = document.createElement("canvas");
        c.width = W * 2; c.height = H;
        c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(a), W, H), 0, 0);
        c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(b), W, H), W, 0);
        shots.push([name, c.toDataURL("image/jpeg", 0.9)]);
      }
    }
  }
  // PNG 連番などの Canvas2D 経路でも、effect だけ GPU で掛ける（gpuFilterBuffer.ts）。
  const viaBuffer = async (layers) => {
    globalThis.__mafterGpuFilters = true;
    return pixels(new Canvas2DCompositor(W, H, "transparent"), (c, s) => c.drawLayer(s, "normal"), layers);
  };
  for (const name of ["lens 110", "blur 6", "dither ordered"]) {
    if (only.length) break;
    const d = diff(await gpu("transparent", cases[name][0]), await viaBuffer(cases[name][0]));
    out.push({ name: `buffer: ${name}`, bg: "transparent", ...d, ok: d.max <= 3 });
  }
  const control = diff(await cpu("#305070", [[blur(6)]]), await gpu("#305070", [[blur(7)]]));
  return { out, control, shots };
}, { only: (process.argv[2] ?? "").split(",").filter(Boolean), wantShots: Boolean(process.env.SHOT_DIR) });
await browser.close();

if (process.env.SHOT_DIR) {
  mkdirSync(process.env.SHOT_DIR, { recursive: true });
  for (const [name, url] of rows.shots) {
    writeFileSync(join(process.env.SHOT_DIR, `${name.replace(/[^\w.-]+/g, "_")}.jpg`), Buffer.from(url.split(",")[1], "base64"));
  }
}
console.table(rows.out);
console.log("負のコントロール（blur 6 と 7）", rows.control);
const failed = rows.out.filter((r) => !r.ok);
const blind = rows.control.max <= 8;
if (failed.length || blind) {
  console.error("FAIL", failed, blind ? "差を検出できていない" : "");
  process.exit(1);
}
console.log("PASS");
