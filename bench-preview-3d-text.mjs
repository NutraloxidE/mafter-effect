/**
 * 編集中プレビューの応答（シーク・ドラッグ・確定編集）を、3D テキスト大量のコンプで測る（§5.5f-2）。
 * 値は「操作してから次のフレームが描き終わるまで」の中央値 ms。
 *
 *   npm run dev
 *   node bench-preview-3d-text.mjs [文字数=40] [--mix]   # --mix: 2D 図形・blur・半透明・blend を混ぜる
 *
 * env: BENCH_URL（既定 http://localhost:5173/）/ BENCH_HEADED=1（実機 GPU で測るときは必須）/ CHROMIUM_PATH
 */
import { chromium } from "playwright";

const count = Number(process.argv[2] ?? 40);
const mix = process.argv.includes("--mix");
const headed = process.env.BENCH_HEADED === "1";
const STEPS = 12;

const browser = await chromium.launch({
  headless: !headed,
  executablePath: process.env.CHROMIUM_PATH,
  args: headed ? [] : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, ignoreHTTPSErrors: true });
  await page.goto(process.env.BENCH_URL ?? "http://localhost:5173/", { waitUntil: "load" });
  await page.waitForFunction(() => window.__mafterEditorStore?.getState().project, null, { timeout: 60000 });
  await page.waitForTimeout(1500);

  const result = await page.evaluate(
    async ({ count, mix, STEPS }) => {
      const s = () => window.__mafterEditorStore.getState();
      const still = (value) => ({ value, keyframes: [] });
      const vec = (x, y, z = 0) => ({ x, y, z });
      const find = (id) => s().project.compositions.flatMap((c) => c.objects ?? []).find((o) => o.id === id);
      const comp = s().addTimelineComp("bench", { width: 1920, height: 1080, fps: 30, duration: 90 });
      s().setCurrentComp(comp);
      const font = "'Noto Sans JP', sans-serif";
      await s().ensureBundledFontAsset(font, 700);
      const spin = {
        value: vec(0, -30),
        keyframes: [
          { frame: 0, value: vec(0, -30), easing: { type: "linear" } },
          { frame: 89, value: vec(0, 30), easing: { type: "linear" } },
        ],
      };
      const ids = [];
      for (let k = 0; k < count; k++) {
        const id = s().addText(`t${k}`);
        const text = find(id).components[0];
        s().updateObject(id, {
          zOrder: 5 + k,
          components: [
            {
              ...text,
              props: {
                ...text.props,
                text: still(`未来${k}`),
                size: still(90),
                color: still({ r: 1, g: 0.3 + 0.06 * ((k * 7) % 10), b: 0.75, a: 1 }),
                font,
                weight: 700,
                geomEnabled: true,
                geomDepth: still(30),
                geomBevelSize: still(2),
              },
            },
          ],
          transform: {
            ...find(id).transform,
            position: still(vec(60 + (k % 8) * 230, 80 + Math.floor(k / 8) * 190)),
            rotation: spin,
          },
        });
        s().setThreeD(id, true);
        ids.push(id);
        if (!mix) continue;
        if (k % 4 === 3) {
          const solid = s().addSolid(`q${k}`);
          s().updateObject(solid, {
            zOrder: 5.5 + k,
            components: [{ type: "solid", props: { color: still({ r: 0.2, g: 0.6, b: 0.9, a: 0.5 }), size: still(vec(300, 60)) } }],
            transform: { ...find(solid).transform, position: still(vec(100 + k * 30, 100 + k * 15)) },
          });
        }
        if (k % 5 === 2) s().addEffect(id, "blur");
        if (k % 3 === 1) s().updateObject(id, { opacity: still(0.5) });
        if (k % 7 === 5) s().updateObject(id, { blendMode: "screen" });
      }
      s().addCamera("cam");
      await new Promise((r) => setTimeout(r, 1500));

      const painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      const measure = async (step) => {
        const times = [];
        for (let i = 1; i <= STEPS; i++) {
          const start = performance.now();
          step(i);
          await painted();
          await painted();
          times.push(performance.now() - start);
        }
        return Math.round(times.sort((a, b) => a - b)[STEPS >> 1]);
      };
      const moved = (i) => ({ transform: { ...find(ids[0]).transform, position: still(vec(i * 10, 50)) } });
      const scrub = await measure((i) => s().setFrame(i * 3));
      const drag = await measure((i) => s().setPreviewOverride({ objectId: ids[0], patch: moved(i) }));
      s().clearPreviewOverride();
      const commit = await measure((i) => s().updateObject(ids[0], moved(i)));
      return { scrub, drag, commit };
    },
    { count, mix, STEPS },
  );
  console.log(JSON.stringify({ count, mix, headed, ...result }));
} finally {
  await browser.close();
}
