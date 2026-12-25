import { chromium } from "playwright";

// Bug B 回帰: comp 切替で他 comp の RAM Preview キャッシュが消えないこと。
const PORT = process.env.VERIFY_PORT ?? "5173";
const URL = `http://localhost:${PORT}/`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));

await page.goto(URL, { waitUntil: "networkidle" });
await page.evaluate(async () => {
  indexedDB.deleteDatabase("mafter-effect-fs");
  indexedDB.deleteDatabase("mafter-effect-preview-cache");
  localStorage.clear();
});
await page.reload({ waitUntil: "networkidle" });
await page.waitForTimeout(800);

const report = await page.evaluate(async () => {
  const S = () => window.__mafterEditorStore.getState();
  for (let i = 0; i < 60 && !(S().project && S().currentCompId); i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!S().project) S().newProject();
  await new Promise((r) => setTimeout(r, 300));

  const sp = (v) => ({ value: v, keyframes: [] });
  const v3 = (x, y) => ({ x, y, z: 0 });
  const out = {};

  const compA = S().project.compositions.find((k) => k.kind === "timeline");
  const compAId = compA.id;

  const compBId = S().addTimelineComp("Comp B");
  S().setCurrentComp(compAId);
  out.compAId = compAId;
  out.compBId = compBId;

  const solidId = S().addSolid("Heavy");
  const fxId = S().addEffect(solidId, "pixelSorter");
  const compAfter = S().project.compositions.find((k) => k.id === compAId);
  const heavy = compAfter.objects.find((o) => o.id === solidId);
  const fx = heavy.effects.find((e) => e.id === fxId);
  S().updateObject(solidId, {
    transform: { ...heavy.transform, position: sp(v3(960, 540)) },
    components: heavy.components.map((c) =>
      c.type === "solid"
        ? { ...c, props: { ...c.props, color: sp({ r: 1, g: 0.3, b: 0.2, a: 1 }), size: sp(v3(400, 300)) } }
        : c,
    ),
    effects: [{
      ...fx,
      props: { ...fx.props, thresholdLow: sp(0.1), thresholdHigh: sp(0.9), angle: sp(45) },
    }],
  }, "setup");
  await new Promise((r) => setTimeout(r, 200));

  const cachingCheckbox = () => {
    const label = [...document.querySelectorAll("label")].find((l) => l.textContent?.trim() === "Caching");
    return label?.querySelector('input[type="checkbox"]') ?? null;
  };

  let cb = cachingCheckbox();
  if (cb?.checked) {
    cb.click();
    await new Promise((r) => setTimeout(r, 200));
  }
  cb = cachingCheckbox();
  cb?.click();
  await new Promise((r) => setTimeout(r, 200));
  out.cacheEnabled = cachingCheckbox()?.checked ?? false;

  for (let f = 0; f <= 10; f++) {
    S().setFrame(f);
    await new Promise((r) => setTimeout(r, 150));
  }

  const { previewCacheService } = await import("/src/editor/previewCacheService.ts");
  let cachedCount = 0;
  for (let i = 0; i < 60; i++) {
    cachedCount = (await previewCacheService.listCachedFrames()).size;
    if (cachedCount >= 5) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  out.cachedBeforeSwitch = cachedCount;

  S().setCurrentComp(compBId);
  await new Promise((r) => setTimeout(r, 800));
  S().setCurrentComp(compAId);
  await new Promise((r) => setTimeout(r, 500));

  const cachedAfterReturn = (await previewCacheService.listCachedFrames()).size;
  out.cachedAfterReturn = cachedAfterReturn;

  return out;
});

console.log("VERIFY_CACHE_COMP_SWITCH", JSON.stringify(report, null, 2));
if (errors.length) console.error("CONSOLE_ERRORS", errors);
const ok =
  report.cacheEnabled &&
  report.cachedBeforeSwitch >= 5 &&
  report.cachedAfterReturn >= report.cachedBeforeSwitch &&
  errors.length === 0;
if (!ok) {
  console.error("FAIL", report);
  process.exitCode = 1;
} else {
  console.log("PASS");
}
await browser.close();
