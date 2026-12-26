// §11.4c 実際のプロジェクト（zip）をエディタで再生し、DOM 描画と GPU 描画の滑らかさを比べる。
//
// 使い方: `npm run dev` 起動後 `BENCH_HEADED=1 node bench-preview-playback.mjs <project.zip> [開始フレーム,...]`
//   値は、実際に描き替わったコマ数/秒と、描き替わる間隔（ms）の中央値・95%点・最大。2 方式を交互に ROUNDS 回測る。
//   env: BENCH_COMP（コンプ名。既定 Master） / BENCH_SEC（1 区間の秒数。既定 5） / ROUNDS（既定 2）
//        BENCH_MODES=dom（片方だけ測る。既定 dom,gpu）
//        BENCH_HEADED=1（実機 GPU で測るときは必須） / BENCH_URL（既定 https://localhost:5173/） / BENCH_CHANNEL（例 chrome）
//        BENCH_SOFTWARE=1（GPU の無い環境でも GPU 描画を試す）
//   150ms を超えて止まった所は、その時のフレームと、画面の更新を止めていた処理（Long Animation Frames）を表の後に出す。
//   H.264 の動画を含むときは BENCH_CHANNEL=chrome を付ける（Playwright 付属の Chromium は再生できない）。
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const [zip, starts = "0,100,300,540,900,1700"] = process.argv.slice(2);
if (!zip) throw new Error("project.zip のパスを渡してください");
const compName = process.env.BENCH_COMP ?? "Master";
const seconds = Number(process.env.BENCH_SEC ?? 5);
const rounds = Number(process.env.ROUNDS ?? 2);
const modes = (process.env.BENCH_MODES ?? "dom,gpu").split(",");
const STALL_MS = 150;

const server = createServer((_req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  createReadStream(zip).pipe(res);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

// 数百 MB の動画は、シークレット相当のメモリ上の IndexedDB だと固まるので、一時プロファイルをディスクに作る。
const profile = mkdtempSync(join(tmpdir(), "mafter-bench-"));
const context = await chromium.launchPersistentContext(profile, {
  viewport: { width: 1600, height: 1000 },
  ignoreHTTPSErrors: true,
  headless: process.env.BENCH_HEADED !== "1",
  channel: process.env.BENCH_CHANNEL,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args: ["--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = context.pages()[0] ?? await context.newPage();
  // GPU 描画の用意は起動時に 1 度だけなので、開く前に許可しておく。
  if (process.env.BENCH_SOFTWARE === "1") await page.addInitScript(() => { window.__mafterGpuPreview = true; });
  await page.goto(process.env.BENCH_URL ?? "https://localhost:5173/");
  await page.waitForFunction(() => window.__mafterEditorStore?.getState().project);
  await page.evaluate(async (url) => {
    const { importZip } = await import("/src/fs/zip.ts");
    const s = window.__mafterEditorStore.getState();
    await importZip(s.getFs(), await (await fetch(url)).arrayBuffer());
  }, `http://127.0.0.1:${server.address().port}/`);
  await page.reload();
  await page.waitForFunction((name) => window.__mafterEditorStore?.getState().project?.compositions.some((c) => c.name === name),
    compName, { timeout: 120000 });
  await page.evaluate((name) => {
    const s = window.__mafterEditorStore.getState();
    s.setCurrentComp(s.project.compositions.find((c) => c.name === name).id);
  }, compName);
  // 動画の写しを作っている間は重く、動画も出ていない。表示が 2 秒続けて消えるまで待つ。
  await page.waitForTimeout(8000);
  await page.waitForFunction(() => {
    if (document.querySelector("[data-testid=media-loading]")) window.__benchIdleSince = null;
    else window.__benchIdleSince ??= performance.now();
    return window.__benchIdleSince !== null && performance.now() - window.__benchIdleSince > 2000;
  }, null, { timeout: 180000, polling: 200 });
  // 別のコンプや、動画の欠けた画面を測ると、軽いぶん速く見える。
  const wrong = await page.evaluate((name) => {
    const s = window.__mafterEditorStore.getState();
    const open = s.project.compositions.find((c) => c.id === s.currentCompId)?.name;
    if (open !== name) return `開いているコンプが ${name} ではなく ${open} です`;
    return document.querySelector("[data-testid=media-failures]")?.textContent ?? null;
  }, compName);
  if (wrong) throw new Error(`測れません: ${wrong}`);
  await page.mouse.click(5, 5);
  console.log("GPU:", await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    return gl ? gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : "WebGL2 なし";
  }));

  const rows = [];
  const stalls = [];
  for (const start of starts.split(",").map(Number)) for (let round = 0; round < rounds; round++) for (const mode of modes) {
    await page.evaluate(({ mode, software }) => {
      if (mode === "dom") window.__mafterGpuPreview = false;
      else if (software) window.__mafterGpuPreview = true;
      else delete window.__mafterGpuPreview;
    }, { mode, software: process.env.BENCH_SOFTWARE === "1" });
    await page.evaluate((f) => window.__mafterEditorStore.getState().setFrame(f), start);
    await page.waitForTimeout(2000);
    const { stalled, ...row } = await page.evaluate(async ({ seconds, stallMs }) => {
      const s = () => window.__mafterEditorStore.getState();
      const from = s().currentFrame;
      const t0 = performance.now();
      let last = from, at = 0, startMs = null, offs = 0, checks = 0, unreadable = 0;
      const gaps = [];
      const stalled = [];
      const worstOff = {};
      const longFrames = [];
      const observer = new PerformanceObserver((list) => longFrames.push(...list.getEntries()));
      if (PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")) observer.observe({ type: "long-animation-frame" });
      s().setPlaying(true);
      while (performance.now() - t0 < seconds * 1000 + (startMs ?? 3000) && s().isPlaying) {
        await new Promise(requestAnimationFrame);
        const now = performance.now();
        const frame = s().currentFrame;
        if (frame !== last) {
          if (startMs === null) startMs = now - t0;
          else {
            gaps.push(now - at);
            if (now - at > stallMs) stalled.push({ frames: `${last}→${frame}`, ms: Math.round(now - at), from: at, to: now });
          }
          at = now;
          last = frame;
        }
        for (const v of document.querySelectorAll("[data-object-id] video")) {
          if (v.error || !v.getAttribute("src")) unreadable++;
          const want = Number(v.dataset.mafterTargetSec);
          if (!(want < v.duration - 0.1)) continue;
          checks++;
          const off = Math.abs(v.currentTime - want);
          if (v.seeking || off > 0.1) offs++;
          worstOff[v.videoWidth] = Math.max(worstOff[v.videoWidth] ?? 0, Number(off.toFixed(2)));
        }
      }
      const drawnByGpu = document.querySelector("[data-testid=gpu-preview]") !== null;
      s().setPlaying(false);
      await new Promise((done) => setTimeout(done, 100));
      observer.disconnect();
      const total = gaps.reduce((a, b) => a + b, 0);
      gaps.sort((a, b) => a - b);
      const at_ = (q) => Math.round(gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))] ?? 0);
      return {
        stalled: stalled.map(({ frames, ms, from, to }) => ({
          frames, ms,
          longFrames: longFrames.filter((l) => l.startTime < to && l.startTime + l.duration > from).map((l) => ({
            ms: Math.round(l.duration),
            blockingMs: Math.round(l.blockingDuration),
            renderMs: l.renderStart ? Math.round(l.startTime + l.duration - l.renderStart) : 0,
            scripts: l.scripts.map((x) => `${Math.round(x.duration)}ms ${x.invoker} ${x.sourceFunctionName} ${x.sourceURL.split("/").pop().split("?")[0]}`),
          })),
        })),
        drawnByGpu, startMs: Math.round(startMs ?? -1), fps: Number(((gaps.length * 1000) / total).toFixed(1)),
        p50: at_(0.5), p95: at_(0.95), max: at_(1), "動画のずれ%": Math.round((100 * offs) / Math.max(1, checks)),
        "読めない動画": unreadable,
        "動画の最大ずれ(秒)": Object.entries(worstOff).map(([w, sec]) => `${w}:${sec}`).join(" "),
      };
    }, { seconds, stallMs: STALL_MS });
    rows.push({ start, mode, ...row });
    for (const stall of stalled) stalls.push({ start, mode, ...stall });
  }
  console.table(rows);
  if (stalls.length > 0) console.log("止まった所:\n" + stalls.map((x) => JSON.stringify(x)).join("\n"));
  if (rows.some((r) => r["読めない動画"] > 0)) console.log("注意: 読めていない動画がある区間を含みます。この結果は比較に使えません。");
  if (rows.some((r) => (r.mode === "gpu") !== r.drawnByGpu)) {
    console.log("注意: gpu の行が GPU で描かれていないか、dom の行が GPU で描かれています。この結果は比較に使えません。");
  }
} finally {
  await context.close();
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
