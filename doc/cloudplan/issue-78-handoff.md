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

## 2027-01-01 continuation — issue78-v2
- 実機 Maxwell smoke v1 14/14 PASS。Work Chromium 158 native capture 8/8 PASS、GPU filter 77/77 PASS。旧 WebGPU parity は一部完了証跡なし。software canvas EMPTY/direct fallback は別扱い。
- 新 diagnostic fixture normal text layer blur→mosaic、Canvas2D writeCalls/writeBytes を追加。21 rows、CPU fixture の read/write >0 を smoke gate にした。Work typecheck/build/browser smoke PASS、layer-raster CPU read/write 各4回/98,560 B、encode 5回。CPU/native CPU/GL/readback PASS、native-upload DIFF（未調査）、canvas EMPTY/direct fallback。物理転送量ではない。
- 次に実機 v2 を同じサイズで再計測し、native-upload DIFF の帰属を切り分け。C1 は同 compositor owner と generation guard を含む小PR、CPU bridge baseline を維持し、eligible resident path の中間 API calls=0 を比較する。C1 本体・1080p/4K・nested/encoder baseline は未完。production は変えない。

## 2027-01-01 B2 continuation — issue78-v3
- v2 CI deploy success。Work v3 full21+targeted3 smoke PASS; native-upload auto mode frame0 max73/6136 px bbox (192,54)-(367,88) on SwiftShader, forced readback max≤1 across 3 samples (frame0=0). Both output readback in observed runs, auto has failed canvas probe. Direct forced readback still device-lost/fallback and sometimes EMPTY. Do not loosen parity or change WebGPU default.
- Test selection URLs: `?autorun=1&fixture=layer-raster&mode=native-upload` versus same + `&readback=1`; direct with `mode=direct&readback=1`. Report v3 records selection and bbox; CPU references always run. Full URL unchanged.
- Next **C1 owner/lease seam implementation in small PR**, not further mandatory bench extensions; #78 §3 allows existingGL seam independently of WebGPU default. Probe/fallback replay investigation is separate; no production change applied. Physical GPU speed/1080p/4K, A0 encode/preview/nested and C1 full chain still outstanding.

## C1a — 同 owner resident seam 実装
- §27.14.2 / WebGL2Compositor.ts: renderResidentLayer + opaque ResidentLayerLease + drawResidentLayer (comp-size normal/mixed normal only); existing GlState/filter runner, no additional context, synchronous lock, independent result, bounded 64 MiB owner lease budget. No production dispatch change; release is mandatory.
- Work browser probe `?autorun=1&resident=1`: two blur→mosaic partial-alpha fixtures vs legacy GPU bridge maxAbs0, repeat maxAbs0, different maxAbs176; read/write/encode=0, binding uploads=0, budget/unsupported/busy/release and context loss/recovery PASS. Full21+targeted3+resident smoke PASS with prior B2 software controls unchanged. tsc/build/player freshness and 52 focused unit tests PASS.
- Next C1b generation guard and connect eligible normal layer chain (stable snapshot/fallback, no CPU readback); C2 real-layer transforms/direct export op; no default enable until hardware performance/pixel gates. Reference is legacy GPU bridge, not proof of CPU mosaic parity or physical transfer count. GPU cache aggregate cap (C3) still outstanding.

## C1b — normal layer opt-in + generation guard（検収未完）
- `__mafterResidentLayer=true` で raster section が mosaic のみの場合同 owner へ接続。stable snapshot、lease release、CPU buffer cache/visibility scan bypass。通常/調整で monotonic token + root/entry/resource/mode epoch を照合。normal 同一 pending key coalesce。調整は render ごと。既定 OFF、schema/INV/production backend 不変。
- Test: https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1&fixture=layer-raster&mode=webgl2&layerResident=1 （CI deploy 後）。Work SwiftShader adopted2/fallback0、CPU read/write 各4（98,560B）→0、encode5→3。CPU parity maxAbs5、224px/各 frame、mean≈0.021 → DIFF、gate maxAbs≤3 を維持。full21 + targeted3 + resident + normal A/B smoke PASS、tsc/build/player freshness、23 focused tests PASS、物理 GPU ではない。
- Next agent: FIRST isolate blur-only vs mosaic-only with same source/alpha and compare CPU reference; fix DIFF without relaxing gate. Add delayed cache/capture/rejection, A→B→A, comp dispose, adjustment lower dependency/device epoch and rapid playback starvation browser regressions; helper unit test alone is not sufficient. Current strict latest may leave old overlay while capture is slower than frame rate; confirm or repair before merge. C2 direct real geometry, C3 nested+budget, D1/D2 and E1/E2/F remain. No production default enable. Existing B2 software canvas EMPTY/direct fallback/native-upload DIFF still tracked.

## C1b follow-up — hardware PASS on parent, exact Mosaic correction + async tests
- User smoke JSON (Maxwell non-fallback, Windows Chrome159, 640×360, timestamp 2027-01-01T10:17:44Z) on parent da2ed5f: 3/3 maxAbs1, adopted2/fallback0, read/write0, p50 21.9→17.7ms. New exact shader below needs new physical report; no 4K/steady-state inference.
- Found serious mosaic-only issue: old GPU average was premultiplied approx, CPU blockAverage straight exact. Same text capture Work maxAbs255 RGBA / 50 opaque before; now both max0, also synthetic colored partial-alpha max0; legacy GPU blur→CPU mosaic max0. CSS-vs-GPU blur max7 and composed max5 remain in forced SwiftShader. New resident-only averageStraight block≤32, larger falls back; legacy GPU average unchanged. Updated seam reference straight exact and checked context loss/lease max0. §27.14.4–5.
- Stage probe: https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1&stages=1 ; generation probe: https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1&generation=1 ; normal A/B unchanged `?autorun=1&fixture=layer-raster&mode=webgl2&layerResident=1`. Deploy success required. Generation Work 6/6 PASS (ABA, rejection, cache, dispose, adjustment ABA, export mode). Full21 normal references and focused 15 + tsc/build/player PASS, targeted seam+stages+generation separately PASS, CI combined rerun required.
- Next: C2 direct transformed layer surface with immutable snapshot replay and explicit lease lifetime, narrow eligibility first; rapid playback starvation/lower dependency/device epoch tests remain, hardware new shader rerun pending. Do not enable default/merge or change schema; known software CSS blur diff remains, no gate relaxation.

## C2a — actual resident layer direct export (opt-in, integer translation)
- §27.14.6. `__mafterResidentLayer=true` + `__mafterResidentExport=true` + WebGL2 export mode; valid latest result lease + stable snapshot, full-res integer XY 2D normal opacity1 no matte/post CSS. drawResidentLayerAt same owner uses translated viewport with restoration; mixed/normal supported. WebGPU flag excludes descriptor; never transfers GL texture to WebGPU. Fallback uses immutable snapshot drawImage at same coordinates, not recapture. Lease release on key change/overlay clear/replacement/exit/dispose, unsupported released immediately. Existing source capture and stable canvas remain.
- Work SwiftShader 640×360 `?autorun=1&c2=1` 6/6 PASS vs C1 stable snapshot: mixed/negative clip max0, normal max1, fractional/opacity fallback max0, explicit released lease replay1 max0. Direct eligible draws1/replay0, composite-only get/put/encode0 vs C1 encode1. WebGPU exclusion/new-generation/dispose lease rejection verified. tsc/build/player freshness/30 focused and C1 generation+stages+seam/loss+normal A/B standalone PASS; prior combined suite timed out in B2 targeted native-upload wait, so no full CI claim. C1 CSS blur software DIFF max5 remains.
- Physical test: https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1&c2=1 (CI deploy confirmation required). Run parent `stages=1`/normal A/B too for exact Mosaic. Next C2b affine/opacity and filter/geometry parity, then C3 cache/nested. Current C2 result does not prove physical transfer count, encode/export throughput, or full GPU residency. No production default/merge.

## C2b — axis-aligned affine + opacity (opt-in)
- §27.14.7, same-owner resident texture in existing WebGL2 quad; Y flip at texel fetch, premultiplied tint, immutable matrix+opacity replay. C2a viewport fast path unchanged. Work rotation20° candidate maxAbs7/22 pixels, removed rotation/shear; unvalidated minification excluded. No gate relaxation.
- Work C2 11/11 PASS: mixed/clip/normal/fractional/opacity/scale/mirrored direct7 maxAbs≤1; rotation/shrink fallback max0; released opacity and released scale+fractional+opacity replay max0, generation/dispose and WebGPU exclusion. Direct composite-only read/write/encode0 vs reference encode1. tsc/player freshness/24 tests PASS. Software GPU, single fixture/640×360, not physical throughput or fully resident export.
- Run https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1&c2=1 after deployment. Next C3 nested/aggregate budget and remaining C2 geometry parity; keep existing opt-in OFF; preview/encoder/physical exact Mosaic still outstanding. Do not merge until gates pass.

## C3 — recursive same-owner nested result + aggregate retained budget (opt-in)
- §27.14.8: `__mafterResidentNested=true` + `__mafterResidentExport=true`; full-res single precomp normal 2D integer XY opaque host; child adjustment mosaic≤32/no CSS; transparent/opaque child bg only. Candidate partial-alpha background max56 due legacy clone double painting, excluded. Capture children before lock, compose bottom-up, independent result copyTexSubImage2D + snapshot; frame-local lease finally release. No nested PNG encode in accepted path. Existing normal child capture and stable snapshot remain.
- Shared 256 MiB logical retained texture budget GL + WebGPU, 64 MiB resident owner cap, reserve/rollback/clear/loss; no live lease eviction. Existing retained sources share budget even without opt-in; scratch/driver/CPU memory excluded. Test 9/9 Work: depth1/2, siblings, different size, transparent max≤1, opacity/partial bg/unsupported/budget falls back max0; direct intermediate read/write/encode0; no retained byte leak per frame. C2 11/11 and seam/loss/resize/release PASS; normal CPU CSS blur DIFF max5 unchanged. tsc/player freshness/32 tests PASS.
- Test https://issue-78-gpu-bench.mafter-effect.pages.dev/gpu-bench.html?autorun=1&c3=1 after CI deploy. Next D1/D2 and A0 encoder/export completion; C2 rotation/shrink/C3 additional geometry and effects remain fallback. Physical GPU/preview parity and full CI not yet verified. Defaults for resident rendering unchanged; no merge.
