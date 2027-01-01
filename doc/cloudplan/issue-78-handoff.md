# #78 統合 GPU 高速化 — 実装引き継ぎ
- Branch: `issue-78-gpu-bench`, base main `ac56c718cbdaa0e6d982ce239db4ace9bafccc94`.
- Tracking: [#78](https://github.com/NutraloxidE/mafter-effect/issues/78), #96/#97 は統合済み。既存 claude/78-phase2-webgpu は変更しない。
- SSoT: spec §27.14.1。production default、schema、INV、project.json、runtime は未変更。

| Phase | 状態 | 次のゲート |
|---|---|---|
| A0 browser diagnostics | 実装、静的検査済み | CI smoke、実機 JSON |
| A0 全体 baseline | 部分実装 | 1080p60/4K30 実機、encode/preview/PNG/nested/VF を追加 |
| B1/B2 native/WebGPU | 既存コード + 切り分け UI | CPU-native vs CPU、direct vs native-upload、canvas vs readback |
| C1以降 GPU-only/高速化 | 未着手 | A0/B2 結果に基づき律速を確定、#78 の順序と gate を遵守 |

## Run
- Intended Pages preview (deployment success required): https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1
- Optional `&size=1080` or `&size=4k` (foreground Chrome/Edge; hardware acceleration on).
- Save JSON at end and attach it to #78. Do not treat fallback as PASS. No persistent storage or upload.
- Local: `npm ci`, `npx vite build --config vite.gpu-bench.config.ts`, `npx vite preview --config vite.gpu-bench.config.ts`, open /gpu-bench.html?autorun=1.
- Automation: `npx playwright install chromium`, `node verify-issue78-bench.mjs`. CI deploys only preview branch; never deploys signaling worker.
- Existing detailed CLI: `bench-webgpu-compositor-parity.mjs` (isolated test profile only), `bench-gpu-raster-baseline.mjs`; reuse those fixtures for full A0, do not relax original thresholds.

## Evidence / limitations
- Local npm ci (ignore scripts), tsc --noEmit and isolated Vite build passed; 3 focused Vitest suites / 13 tests passed.
- Browser startup locally blocked: /usr/bin/chromium wrapper points to absent executable, browser download blocked by environment policy. CI smoke is wired but not yet observed. No physical GPU result.
- Timings are three warmed single-frame samples, not steady-state export throughput. p95 is a smoke statistic, not a statistically reliable tail estimate. Diagnostic readback excluded from timed samples, canvas API counts are limited to instrumented 2D APIs; WebGPU byte number is lower bound, not full physical transfers. CPU label means CPU compositor, not proof each effect runs on CPU.
- Native capture may be unavailable without browser support/flags. The mosaic route can intentionally select WebGL2; inspect counters, do not force WebGPU or loosen tolerance. Compare native against native reference only when that reference is verified. A0 must still cover WebCodecs encoder queue, actual output parity, nested mixed paths, resource lifetime.
- Known prior Iris Xe result: WebGL2 1.1–4.7ms, WebGPU 5.5–26.2ms, direct 26.4–38.6ms; native vs foreignObject maxAbs 72. Do not claim a speedup until measured with same fixture/device.
- Next agent: read #78 body and comments first, collect CI/real-device reports, fix any smoke failures on this branch, then extend A0. Preserve existing WebGL2 default until performance and pixel gates pass. Commit each phase and append exact commands/results/remaining tasks to progress.md.
