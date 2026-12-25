// §11.4 動画レイヤーの再生同期ゲート。画面上端にフレーム番号を 2 進で焼いた動画を再生し、
// 「タイムラインの位置」と「実際に出ている絵」のコマ差と、絵が止まっていた最長時間を測る。
//
//   slowAudio … 音声 decode に 4 秒かかる動画（旧: 最初だけ動いて固まる）
//   cutJump   … 音声付き 4K 長 GOP で読み出し位置が飛ぶカット（旧: seek をやり直し続けて最後まで絵が出ない）
//   pastEnd   … レイヤーがソース尺より長い（最終フレームで静止する）
//   gap       … 同じ素材の 2 クリップの間が空く
//   multi     … 3 本同時
//   nested    … ネスト comp の中で別素材の 4K へ切り替わる（旧: 先読みされず、入ってから読み込んで遅れる）
//
// 使い方: `npm run dev` 起動後 `node verify-video-playback-sync.mjs [case,...]`（ffmpeg が必要）
//   MAFTER_GPU_PREVIEW=1 … GPU の無い環境でも GPU プレビュー（§11.4c）で再生する
//   MAFTER_TEST_URL（既定 https://localhost:5173/） / PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH（H.264 を再生できる Chrome）
import { execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chromium } from "playwright";

const URL_ = process.env.MAFTER_TEST_URL ?? "https://localhost:5173/";
const only = (process.argv[2] ?? "").split(",").filter(Boolean);
const CASES = {
  slowAudio: { slowDecodeMs: 4000, clips: [["hd.mp4", 0, 300, 0]], maxStartMs: 1500, maxFreezeMs: 500 },
  cutJump: { clips: [["hd.mp4", 0, 20, 0], ["4k.mp4", 20, 200, 240]], maxStartMs: 1500, maxFreezeMs: 2500 },
  pastEnd: { clips: [["hd.mp4", 0, 240, 360]], maxStartMs: 1500, maxFreezeMs: 500 },
  gap: { clips: [["hd.mp4", 0, 60, 0], ["hd.mp4", 80, 240, 60]], maxStartMs: 1500, maxFreezeMs: 900 },
  nested: { nested: true, clips: [["hd.mp4", 0, 90, 0], ["4k.mp4", 90, 240, 240]], maxStartMs: 1500, maxFreezeMs: 700, maxOffPct: 25 },
  multi: { clips: [["hd.mp4", 0, 240, 0], ["hd.mp4", 0, 240, 60], ["hd.mp4", 0, 240, 120]], maxStartMs: 1500, maxFreezeMs: 500 },
};
const SOURCE_FRAMES = 420;

const dir = mkdtempSync(join(tmpdir(), "mafter-video-sync-"));
const bits = Array.from({ length: 10 }, (_, i) =>
  `drawbox=x=${i * 64}:y=0:w=64:h=64:color=black:t=fill,` +
  `drawbox=x=${i * 64}:y=0:w=64:h=64:color=white:t=fill:enable='mod(floor(n/${2 ** i})\\,2)'`).join(",");
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
ffmpeg("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=14", "-f", "lavfi", "-i", "sine=f=440:d=14",
  "-vf", `${bits},format=yuv420p`, "-c:v", "libx264", "-preset", "veryfast", "-g", "250", "-c:a", "aac", join(dir, "hd.mp4"));
ffmpeg("-i", join(dir, "hd.mp4"), "-vf", "scale=3840:2160:flags=neighbor", "-c:v", "libx264", "-preset", "superfast",
  "-crf", "20", "-g", "9999", "-keyint_min", "9999", "-sc_threshold", "0", "-c:a", "copy", join(dir, "4k.mp4"));

const server = createServer((req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  createReadStream(join(dir, basename(req.url))).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const media = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(),
});
let failed = false;

for (const [name, c] of Object.entries(CASES)) {
  if (only.length && !only.includes(name)) continue;
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 }, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  if (process.env.MAFTER_GPU_PREVIEW) await page.addInitScript(() => { window.__mafterGpuPreview = true; });
  if (c.slowDecodeMs) {
    await page.addInitScript((ms) => {
      const original = AudioContext.prototype.decodeAudioData;
      AudioContext.prototype.decodeAudioData = async function (bytes) {
        const decoded = await original.call(this, bytes);
        await new Promise((r) => setTimeout(r, ms));
        return decoded;
      };
    }, c.slowDecodeMs);
  }
  await page.goto(URL_);
  await page.waitForFunction(() => window.__mafterEditorStore?.getState().project);
  await page.waitForTimeout(400);
  await page.evaluate(async ({ clips, media, nested }) => {
    const s = () => window.__mafterEditorStore.getState();
    const compId = s().addTimelineComp("sync", { width: 1280, height: 720, fps: 30, duration: 300 });
    const assets = {};
    for (const [file, inPoint, outPoint, trimStart] of clips) {
      if (!assets[file]) {
        const blob = await (await fetch(media + file)).blob();
        assets[file] = await s().importVideoAsset(new File([blob], file, { type: "video/mp4" }));
      }
      const id = s().addVideoLayer(assets[file]);
      const obj = s().project.compositions.find((x) => x.id === compId).objects.find((o) => o.id === id);
      s().updateObject(id, {
        inPoint, outPoint,
        components: obj.components.map((m) => ({ ...m, props: { ...m.props, trimStart } })),
      });
    }
    if (nested) {
      const parentId = s().addTimelineComp("parent", { width: 1280, height: 720, fps: 30, duration: 300 });
      s().setCurrentComp(parentId);
      s().addCompLayer(compId);
    }
  }, { clips: c.clips, media, nested: c.nested === true });
  await page.waitForTimeout(1500);
  await page.mouse.click(5, 5);

  const samples = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 640; canvas.height = 64;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    const shownFrame = (v) => {
      if (v.readyState < 2) return null;
      const k = v.videoWidth / 1280;
      g.drawImage(v, 0, 0, 640 * k, 64 * k, 0, 0, 640, 64);
      const px = g.getImageData(0, 32, 640, 1).data;
      let n = 0;
      for (let i = 0; i < 10; i++) if (px[(i * 64 + 32) * 4] > 128) n |= 1 << i;
      return n;
    };
    const store = window.__mafterEditorStore.getState();
    const out = [];
    const t0 = performance.now();
    store.setPlaying(true);
    while (performance.now() - t0 < 6000) {
      await new Promise(requestAnimationFrame);
      out.push({
        ms: performance.now() - t0,
        frame: window.__mafterEditorStore.getState().currentFrame,
        videos: [...document.querySelectorAll("[data-object-id] video")]
          .map((v) => ({ want: Math.round(Number(v.dataset.mafterTargetSec) * 30), shown: shownFrame(v) })),
      });
    }
    return out;
  });
  await context.close();

  const startMs = samples.find((s) => s.frame > 0)?.ms ?? Infinity;
  const running = samples.filter((s) => s.ms >= startMs);
  let maxFreezeMs = 0;
  const frozenSince = new Map();
  const offs = [];
  for (const s of running) {
    s.videos.forEach((v, i) => {
      const want = Math.min(v.want, SOURCE_FRAMES - 1);
      const ok = v.shown !== null && Math.abs(v.shown - want) <= 2;
      offs.push(ok ? 0 : 1);
      const key = i;
      const last = frozenSince.get(key);
      // 終端の静止は正しい。動くべき間に絵が変わらない時間だけ数える。
      if (!last || last.shown !== v.shown || want >= SOURCE_FRAMES - 2) frozenSince.set(key, { shown: v.shown, ms: s.ms });
      else maxFreezeMs = Math.max(maxFreezeMs, s.ms - last.ms);
    });
  }
  const tail = running.slice(-20).flatMap((s) => s.videos);
  const settled = tail.length > 0 && tail.every((v) => v.shown !== null && Math.abs(v.shown - Math.min(v.want, SOURCE_FRAMES - 1)) <= 2);
  const offPct = (100 * offs.reduce((a, b) => a + b, 0)) / Math.max(1, offs.length);
  const pass = startMs <= c.maxStartMs && maxFreezeMs <= c.maxFreezeMs && settled && offPct <= (c.maxOffPct ?? 100);
  failed ||= !pass;
  console.log(`${pass ? "PASS" : "FAIL"} ${name}: 開始 ${Math.round(startMs)}ms / 最長静止 ${Math.round(maxFreezeMs)}ms / ` +
    `2 コマ超のずれ ${offPct.toFixed(0)}% / 最後は${settled ? "同期" : "ずれたまま"}`);
}
await browser.close();
server.close();
rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
