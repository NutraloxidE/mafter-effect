// 実フォルダーのプロジェクト（spec §20.4c）を、ビルド済みの Electron で確かめる。
//   npx cross-env ELECTRON_FILE=1 npx vite build && npm run electron:build-main
//   node verify-electron-project-folder.mjs            （Linux の画面なし環境では xvfb-run -a を付ける）
// ELECTRON_APP=<パッケージ済みの実行ファイル> を渡すと、それを起動する。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron } from "playwright";
import JSZip from "jszip";

const work = await mkdtemp(path.join(tmpdir(), "mafter-electron-"));
const userData = path.join(work, "user-data");
const dir = (name) => path.join(work, name);
const readProject = async (folder) => JSON.parse(await readFile(path.join(folder, "project.json"), "utf8"));
const layerNames = (project) => project.compositions.flatMap((c) => (c.objects ?? []).map((o) => o.name));

let app;
let page;
let alerts;

async function launch() {
  alerts = [];
  const packaged = process.env.ELECTRON_APP;
  app = await _electron.launch({
    ...(packaged ? { executablePath: packaged } : {}),
    args: [...(packaged ? [] : ["."]), `--user-data-dir=${userData}`, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  page.on("dialog", (d) => { alerts.push(d.message()); void d.accept(); });
  await page.waitForFunction(() => window.__mafterEditorStore?.getState().project);
}

/** 次の OS フォルダー選択で folder が選ばれたことにする（null はキャンセル）。 */
const choose = (folder) => app.evaluate(({ dialog }, picked) => {
  dialog.showOpenDialog = async () => ({ canceled: picked === null, filePaths: picked === null ? [] : [picked] });
}, folder);
const click = (name) => page.getByRole("button", { name }).click();
const locationIs = (text) => page.waitForFunction(
  (t) => document.querySelector('[data-testid="project-location"]')?.textContent === `保存場所: ${t}`, text);
const state = () => page.evaluate(() => {
  const s = window.__mafterEditorStore.getState();
  return { project: s.project, folder: s.projectFolder?.path ?? null };
});
const addText = (name) => page.evaluate((n) => { window.__mafterEditorStore.getState().addText(n); }, name);
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${what}`);
}
const ok = (what) => console.log(`PASS ${what}`);

try {
  const a = dir("プロジェクト A");
  const b = dir("b");
  const c = dir("c");
  for (const d of [a, b, c]) await mkdir(d);
  await writeFile(path.join(a, "README.md"), "mine");

  await launch();
  await locationIs("アプリ内");
  await addText("内部レイヤー");
  const assetPath = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(64, 64);
    canvas.getContext("2d").fillRect(0, 0, 64, 64);
    const file = new File([await canvas.convertToBlob()], "box.png", { type: "image/png" });
    const s = window.__mafterEditorStore.getState();
    const id = await s.importImageAsset(file);
    s.addImageLayer(id, "画像");
    return window.__mafterEditorStore.getState().project.assets.find((x) => x.id === id).path;
  });
  ok("起動: アプリ内保存で開く");

  await choose(null);
  await click(/^フォルダーへ保存/);
  await locationIs("アプリ内");
  await choose(a);
  await click(/^フォルダーへ保存/);
  await locationIs(a);
  assert.ok(existsSync(path.join(a, ...assetPath.split("/"))));
  assert.deepEqual(layerNames(await readProject(a)).sort(), ["内部レイヤー", "画像"].sort());
  ok("保存: 素材ごとフォルダーへ写る");

  await addText("フォルダーで追加");
  await until(async () => layerNames(await readProject(a)).includes("フォルダーで追加"), "自動保存");
  ok("自動保存: 編集がフォルダーの project.json に届く");

  await choose(a);
  await click(/^別のフォルダーへ保存/);
  await page.getByText("既にプロジェクトがあります").waitFor();
  ok("保存: 既にあるプロジェクトは上書きしない");

  await choose(b);
  await click("New");
  await locationIs(b);
  assert.equal((await state()).project.meta.name, "b");
  assert.ok(layerNames(await readProject(a)).includes("フォルダーで追加"));
  assert.equal(await readFile(path.join(a, "README.md"), "utf8"), "mine");
  ok("New: 別フォルダーに作り、元のフォルダーは変えない");

  await choose(c);
  await click(/^📂/);
  await page.getByRole("dialog", { name: "プロジェクトのないフォルダー" }).waitFor();
  await click("キャンセル");
  assert.deepEqual(await readdir(c), []);
  ok("開く: プロジェクトの無いフォルダーは、選ぶまで何も書かない");

  const zip = new JSZip();
  zip.file("project.json", await readFile(path.join(a, "project.json")));
  zip.file(assetPath, await readFile(path.join(a, ...assetPath.split("/"))));
  zip.file("__MACOSX/junk", "x");
  await choose(c);
  await page.locator('input[accept=".zip"]').setInputFiles({ name: "p.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) });
  await locationIs(c);
  assert.ok(!existsSync(path.join(c, "__MACOSX")));
  assert.ok(existsSync(path.join(c, ...assetPath.split("/"))));
  ok("zip: 選んだフォルダーに展開して開く");

  await choose(a);
  await click(/^📂/);
  await locationIs(a);
  assert.ok(layerNames((await state()).project).includes("フォルダーで追加"));
  await page.waitForFunction(() => [...document.querySelectorAll("img")].some((i) => i.naturalWidth === 64));
  ok("開く: レイヤーと画像が戻る");

  // 32MB 以上は OPFS の写しから再生する。末尾に free box を足して大きくした mp4 を使う。
  const pad = Buffer.alloc(40 * 1024 * 1024);
  pad.writeUInt32BE(pad.length, 0);
  pad.write("free", 4, "latin1");
  const source = path.join(import.meta.dirname, "for-debug-data", "video_test.mp4");
  const big = path.join(work, "big.mp4");
  await writeFile(big, Buffer.concat([await readFile(source), pad]));
  await page.locator('input[accept^="video/"]').setInputFiles(big);
  await until(async () => (await state()).project.assets.some((x) => x.kind === "video"), "動画の取り込み");
  const videoPath = (await state()).project.assets.find((x) => x.kind === "video").path;
  const copies = () => page.evaluate(async () => {
    const cache = await (await navigator.storage.getDirectory()).getDirectoryHandle("media-cache");
    const names = [];
    for await (const [ns, dir] of cache.entries()) {
      if (ns.startsWith("folder-")) for await (const name of dir.keys()) names.push(decodeURIComponent(name));
    }
    return names;
  });
  const videoShown = () => page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => v.readyState >= 2 && v.videoWidth > 0));
  const reopen = async () => {
    await choose(a);
    await click(/^📂/);
    await until(async () => (await state()).folder === a && !(await page.locator('[role="status"]', { hasText: "開いています" }).count()), "開き直し");
  };
  await app.close();
  await launch();
  await videoShown();
  const first = await copies();
  assert.equal(first.length, 1);
  assert.ok(first[0].startsWith(`${videoPath}@`));
  await app.close();
  await writeFile(path.join(a, ...videoPath.split("/")), Buffer.concat([await readFile(big), Buffer.from([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65])]));
  await launch();
  await videoShown();
  const second = await copies();
  assert.equal(second.length, 1);
  assert.notEqual(second[0], first[0]);
  await reopen();
  await locationIs(a);
  ok("大きい動画: 再生でき、アプリの外で差し替えても古い写しを使わない");

  // 直後に終了しても、書き終えてから落ちる。
  await addText("終了直前");
  await app.close();
  assert.ok(layerNames(await readProject(a)).includes("終了直前"));
  await launch();
  await locationIs(a);
  assert.ok(layerNames((await state()).project).includes("終了直前"));
  ok("再起動: 前回のフォルダーを、終了直前の編集も含めて開く");

  await app.close();
  await rename(a, dir("moved"));
  await launch();
  await locationIs("アプリ内");
  assert.ok(alerts.some((m) => m.includes("フォルダーが見つかりません")));
  assert.ok(layerNames((await state()).project).includes("内部レイヤー"));
  assert.ok(!existsSync(a));
  await app.close();
  await rename(dir("moved"), a);
  await launch();
  await locationIs(a);
  ok("フォルダーが無いとき: アプリ内のプロジェクトを開き、戻せばまた開く");

  await click("フォルダーを閉じる");
  await locationIs("アプリ内");
  const inner = layerNames((await state()).project);
  assert.ok(inner.includes("内部レイヤー") && !inner.includes("フォルダーで追加"));
  assert.ok(layerNames(await readProject(a)).includes("終了直前"));
  ok("閉じる: アプリ内のプロジェクトへ戻り、フォルダーは残る");
  await page.evaluate(() => window.__mafterEditorStore.getState().saveToFs());
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  await rm(work, { recursive: true, force: true, maxRetries: 5 });
}
