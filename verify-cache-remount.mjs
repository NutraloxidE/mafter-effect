import { chromium } from "playwright";

// Bug A 回帰: Caching トグルで DomRenderer remount せずネスト comp が空にならないこと。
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

  const solidId = S().addSolid("Solid");
  const compWithSolid = S().project.compositions.find((k) => k.id === compAId);
  const obj = compWithSolid.objects.find((o) => o.id === solidId);
  S().updateObject(solidId, {
    transform: { ...obj.transform, position: sp(v3(960, 540)) },
    components: obj.components.map((c) =>
      c.type === "solid"
        ? { ...c, props: { ...c.props, color: sp({ r: 0.2, g: 0.6, b: 1, a: 1 }), size: sp(v3(400, 300)) } }
        : c,
    ),
  }, "setup");

  const compBId = S().addTimelineComp("Comp B");
  out.compBId = compBId;
  const nestLayerId = S().addCompLayer(compAId);
  out.nestLayerId = nestLayerId;

  const countNestedChildren = () => {
    const root = document.querySelector('[data-testid="preview-canvas-root"]');
    if (!root || !nestLayerId) return -1;
    const layerEl = root.querySelector(`[data-object-id="${nestLayerId}"]`);
    if (!layerEl?.firstElementChild) return 0;
    return layerEl.firstElementChild.children.length;
  };

  const cachingCheckbox = () => {
    const label = [...document.querySelectorAll("label")].find((l) => l.textContent?.trim() === "Caching");
    return label?.querySelector('input[type="checkbox"]') ?? null;
  };

  S().setFrame(5);
  await new Promise((r) => setTimeout(r, 500));
  out.childrenBeforeCache = countNestedChildren();

  const cb = cachingCheckbox();
  out.hadCheckbox = !!cb;
  if (cb && !cb.checked) cb.click();
  await new Promise((r) => setTimeout(r, 200));
  out.cacheEnabled = cachingCheckbox()?.checked ?? false;

  S().setFrame(10);
  await new Promise((r) => setTimeout(r, 1500));
  out.childrenAfterCache = countNestedChildren();

  return out;
});

console.log("VERIFY_CACHE_REMOUNT", JSON.stringify(report, null, 2));
if (errors.length) console.error("CONSOLE_ERRORS", errors);
const ok =
  report.nestLayerId &&
  report.childrenBeforeCache > 0 &&
  report.cacheEnabled &&
  report.childrenAfterCache > 0 &&
  errors.length === 0;
if (!ok) {
  console.error("FAIL", report);
  process.exitCode = 1;
} else {
  console.log("PASS");
}
await browser.close();
