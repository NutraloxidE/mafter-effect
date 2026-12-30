# Mafter Effect — AI Agent Initialization

> **Mafter Effect = After Effects, but with Markup language.**
> Git管理可能 / HTML・CSS・JS をネイティブに扱う / AI フレンドリーな映像制作エンジン。

---

## SSoT 宣言

仕様の唯一の正は **[doc/mafter-effect-spec.md](doc/mafter-effect-spec.md)** である。
矛盾が生じた場合の優先順位:
1. `§5 データスキーマ`（TypeScript 型）
2. `§4 不変条件 (INVARIANTS)`
3. `§15 マイルストーン受け入れ条件`
4. その他の散文

実装に疑問が生じたら**まず仕様書を参照**すること。散文を根拠にスキーマを変えてはならない。

---

## 運用体制（重要・2026-07 更新）

> **Claude Fable 5 は 2026-07-07 で利用不可。** 以降は **Claude Code (Opus 4.8) と Cursor (Composer 2.5) のどちらも設計・spec 編集・実装を担当してよい**（旧来の「設計=Claude Code / 実装=Cursor」固定分業は無効のまま）。
> 引き継ぎの現在地・残タスクは `progress.md` の「2026-07-02（Claude Fable 5）引き継ぎ記録」と「Next steps」を正とする。

ただし以下は **勝手に進めず、編集・実装の前に必ずユーザーへ確認する**（選択肢＋推奨案を提示）:

- **INVARIANT（INV-1〜INV-6 等）の追加・変更・緩和**
- **§5 データスキーマ（TypeScript 型）の追加・変更**
- **`project.json` の直列化形式の変更**

上記以外（散文の追記・整理、§5/INV に触れない spec 更新、実装・リファクタ・テスト）は Cursor 主導でよい。
いずれの場合も「先に spec → 次に実装」の順を厳守し、SSoT を壊さない。

---

## 進捗管理ルール（必須）

**セッションをまたぐ進捗・未達成タスクは必ず [progress.md](progress.md) に記録する。**

- 実装を開始する前に `progress.md` を読み、前セッションの状態を把握する。
- セッション終了時（または大きな変更後）は `progress.md` を更新する。
- 記録すべき内容:
  - 完了したマイルストーン・タスク
  - 未完了・未着手のタスク（何が残っているか）
  - 既知のバグ・課題
  - 次にやるべきこと（Next steps）

---

## 機能追加ワークフロー（必須）

新機能・バグ修正・レンダリング変更の着手〜完了は、正本 **[.claude/skills/implementation-loop/SKILL.md](.claude/skills/implementation-loop/SKILL.md)** に従う（ここに手順を重複記載しない）。

> 「先に仕様、次に実装」を徹底する。spec を更新せずにコードだけ変えると SSoT が壊れる。

### 作品フォルダー用 AI 説明書の更新（必須完了条件）

**新機能・エフェクトを追加するたび、同一 PR で [doc/project-folder/claude.md](doc/project-folder/claude.md) を更新する。** 既存機能の操作・保存形式・互換性・描画/export 等に影響する変更も対象。説明書未更新の該当変更は完了扱いにしない。手順・記載要件・対象外変更の理由記載は同文書 §13 に従う。仕様正本は引き続き spec/schema/registry。

---

## プロジェクト構造

```
mafter-effect/
 ├ src/                    # アプリ本体（TypeScript / React）
 ├ doc/
 │   └ mafter-effect-spec.md  # ★ 仕様書（SSoT）
 ├ CLAUDE.md               # このファイル（AI 用 ground truth）
 ├ progress.md             # ★ セッション間進捗記録
 └ project.json            # ユーザープロジェクト本体（タイムライン等）
```

ランタイム: **React + Vite + TypeScript(strict)**。`npm run dev` でブラウザ起動。

---

## 不変条件（INVARIANTS） — 絶対に破らないこと

| ID | 条件 |
|----|------|
| **INV-1** | `resolve(comp, frame)` は純関数。`Math.random` / `Date.now` / DOM / network 禁止。乱数は seeded helper のみ。 |
| **INV-2** | 同一 frame の preview・browser export・headless export は scene 解決値が一致する。 |
| **INV-3** | `SceneObject` / `Composition` / Timeline / Keyframe はレンダラに依存しない。Renderer は `ResolvedScene` のみ受け取る。 |
| **INV-4** | `IndexedDbFs` と `NodeFs` は同一パス構成を生成。zip 書き出しもフォルダ構成と一致。 |
| **INV-5** | 時間の正準単位は整数 `Frame`。秒は `frame / fps` で導出する派生値。 |
| **INV-6** | オブジェクト・コンポ・アセットの参照はすべて stable ID（ULID）。`name` は参照に使わない。 |

---

## コアアーキテクチャ

### データモデル

```
SceneObject
 ├ Transform (anchor / position / rotation / scale) — すべて AnimatedProp<Vec3>
 ├ opacity   — AnimatedProp<number> (0..1)
 ├ components[] — Component[] (built-in or plugin)
 └ parent    — ObjectId | null (transform 継承のみ)
```

- **objects は flat list**。ツリーは `parent` 参照から導出（`children[]` は持たない）。
- `zOrder`（fractional）が描画順。`parent`（transform 継承）と直交する。
- `project.json` 直列化時は `objects` を **id 昇順でソート**。

### レンダリングパイプライン

```
resolve(comp, frame) → ResolvedScene → DomRenderer.renderFrame()
```

- `resolve()` は純関数。parent チェーンを畳んで `worldTransform: Mat4` を各オブジェクトに焼き込む。
- `DomRenderer` はフラット構造（ネストしない）。各オブジェクトを兄弟 div として `matrix3d(worldTransform)` + `opacity` + `z-index` で並べる。

### Transform 合成順（確定）

```
L = T(position) · R(rotation) · S(scale) · T(-anchor)
W_child = W_parent · L_child
```

- Euler 適用順: **Z·Y·X**（degrees）
- 原点: 左上、+x 右 / +y 下 / +z 手前

---

## MVPマイルストーン

| マイルストーン | 内容 | 受け入れ条件の概要 |
|---|---|---|
| **M0** Foundations | project.json schema + IndexedDbFs + zip export/import | 作成→保存→再読込→zip→reimport が byte 等価 |
| **M1** Core animation | Object/Transform/Keyframe/Easing + resolve() + DomRenderer + Undo/Redo | solid/text/image を bezier easing でアニメート、Cmd-Z/Shift-Cmd-Z が動く |
| **M2** HTML comp + expression | HTML Composition (Model A) + 純関数エクスプレッションエンジン | params keyframe アニメート、wiggle 再現可能 |
| **M3** Export | 決定論 frame ステップ + WebCodecs/PNG連番 + 音声 mux | 5 秒尺を webm/mp4/連番に書き出せる |
| **M4** Plugin API v1 | フル登録 API + plugins/ ロード + サンプル plugin | 第三者 plugin が component を登録しタイムラインで使用可 |

> **MVP = M0–M4**。M1–M3 でコア型を凍結してから M4 に入ることを推奨。

---

## 主要な設計決定（確定済み）

- **HTML comp 隔離**: Shadow DOM（headless export を 1 screenshot で済ませるため）
- **FS→module loader**: `fs.readText(path)` → `Blob` → `URL.createObjectURL` → dynamic `import()`
- **expression 例外**: フォールバックは `ctx.value`（レンダリングは止めない）
- **Undo/Redo**: command + 逆 patch（JSON patch 推奨）、スタックはセッション内のみ
- **状態管理**: Zustand 推奨（プロジェクトデータの正は FS、ストアはその投影）
- **video/audio**: MVP 含む（best-effort）。`compRef`（precomp）は将来

---

## 実装ガイドライン

- TypeScript strict モードを維持する。`any` は使わない。
- コメントは「なぜ」が非自明な場合のみ書く。「何をしているか」はコードから読める。
- 新機能追加前に仕様書の該当セクションを確認する。
- テストは INV-1〜INV-6 の検証を優先する。
- `project.json` の読み書きは必ず正準シリアライズ（キー順固定・id ソート・末尾改行）を通す。
- **クラウド（Linux）インスタンスでテストを作成・実行する際も、Windows でそのまま動くコードを書く。** パス区切りは `path.join`/`path.posix` 等で吸収し `/` 直書き禁止、改行コード・大文字小文字を区別するファイルシステム前提のパス比較・シェルスクリプト（bash 専用構文や `rm -rf` 等の POSIX コマンド直書き）・環境変数の `$VAR`/`%VAR%` 差異に注意する。Node の `child_process`/`fs` は cross-platform な API のみ使用し、OS 依存箇所が避けられない場合はテスト側で分岐またはスキップする。

### 実装ループ（隔離・正本はスキル）

新機能・バグ修正・レンダリング/UI 変更に着手するたび、最初に **[.claude/skills/implementation-loop/SKILL.md](.claude/skills/implementation-loop/SKILL.md)** を読んで実行する。手順・チェックリスト・分岐・一貫性ゲートはすべてスキル側に集約し、**本ファイルには重複しない**。

### Store 投影と FS 正本の整合（zip / export 配線で必須）

Zustand ストアは **IndexedDbFs の投影**（§17）。UI はストア、zip・bundle 書き出しは **FS を直接読む**。新機能で「保存」「ダウンロード」「書き出し」を足すときは次を守る:

1. **FS を読む前に必ず `await saveToFs()` / `saveProject` でストア→FS をフラッシュする**（`applyCommand` 内の `void saveProject` は非同期・失敗も握りつぶすため、export 経路では不十分）。
2. **`newProject` などメモリだけ切り替える操作**は FS も同期する（旧 `project.json`・`assets/*` が残ると zip が UI と無関係な内容になる）。新規プロジェクト時は FS を掃除してから正準 `project.json` を書く。
3. **エディタから FS に触るときは `store.getFs()` を使う**。パネルごとに `new IndexedDbFs("mafter-effect-fs")` を重複生成しない（同一 DB 名でも別インスタンス＋フラッシュ漏れで「保存したのに古い zip」が起きる）。
4. **serialize 失敗は export でユーザーに見せる**（黙って古い FS を zip すると「ボタンが壊れた」ように見える）。

### 新描画レイヤーオブジェクトの export 正常化（他経路無回帰・必須）

新型の描画コンポーネント（`video` / `image` / 将来の shape 等）や、既存型の **export 専用キャプチャ経路**（`foreignObject` インライン化・seek・フレーム待ち等）を直すときは、**その型の export を直すことだけを完了条件にしない**。共有パイプラインを変えると、触っていない型・触っていない書き出し形式だけが静かに壊れる（camera bundle-bake 誤判定と同型の「片経路だけ」回帰）。

**守ること:**

1. **共有コードの変更は最小・型別オプトイン** — `rasterCapture.ts` / `DomRenderer` / `videoElementSync.ts` / `exporter.ts` / `compFrameCapture.ts` 等を触るとき、全レイヤー・全フレームに一律適用する挙動変更を避ける。新型専用は `c.type` 分岐・`exportVideoStep` / `inlineVideoFrames` のような**経路・型フラグ**で閉じる。
2. **書き出し経路を横断して列挙** — 修正の影響を受けうる経路を Phase 2 で必ず書き出す: browser export（mp4 / webm / PNG 連番）/ `compFrameCapture`（ネスト precomp・調整レイヤー raster）/ Web bundle player（§11.7）/ preview（INV-2）。新型用 verify だけ緑にして終わらない。
3. **既存 export の回帰ゲート** — 変更後は少なくとも次を無回帰確認する（該当するもの）: 既存 `verify-*-export*.mjs`・blend / 調整 / fast 系 displacement・solid+text+image のみコンプ・bundle bake 件数・`npm test` の export / raster / bundle 関連。新型の verify 追加は歓迎だが、**既存シナリオの PASS を置き換えない**。
4. **preview 専用と export 専用の分離** — preview 再生最適化（例: `video.play()`）と export 決定論（seek + `requestVideoFrameCallback`）は共有ヘルパでも**モード分岐**を維持。一方を直して他方のフレーム精度・速度を壊さない。

詳細チェックリストは [.claude/skills/add-layer-component-type/SKILL.md](.claude/skills/add-layer-component-type/SKILL.md) の export 節と [.claude/skills/implementation-loop/SKILL.md](.claude/skills/implementation-loop/SKILL.md) Phase 4c を参照。

### 分散描画の性能結論（必須・「効いているように見えて 1 枚も使われていない」事故の防止）

Render Swarm など**リモートで作った成果物**について速度の結論を述べる前に、**先に 2 点を証明する**:

1. **採用されたか** — その成果物が最終出力（zip / 動画）に実際に入ったか。応答が返った・カウンタが増えた、は採用の証拠にならない。
2. **同じ画か** — ホストがローカルで描いた場合と許容差以内で一致するか。

2026-08-12 に、`Frames from workers: 10` を分散が効いた証拠として扱ったが、実際は**受信数**を数えていただけで採用は 0 枚だった（worker の zip はフレームを範囲先頭からの 0 始まりで命名するのに、ホストが絶対フレーム番号として読んでいた）。ホストが 150 枚すべて描き直した上に往復待ちを払い、「分散したのに遅い」という誤った結論に到達しかけた。同日、動画レイヤーの抜けた劣化ブロックも「返ってきた」ので成功扱いされかけている。

**守ること:**

- 指標を根拠に使う前に**負のコントロール**を取る（対象を外したら値が変わることを確認する）。
- カウンタは「到着数」ではなく「**出力に採用された数**」を数える。
- 回帰・平均を出す前に、その標本が**測りたい経路を通っているか**確認する（フォールバック・劣化したジョブを混ぜない）。
- コード側の対応物: `strictFootage`（フッテージが目標時刻に届かなければジョブを失敗させる）＋スポットチェック照合。**報告の基準もこれと同じにする。**

### bundle player の再ビルド（必須・「動画は出るが新機能だけ効かない」事故の防止）

Web bundle export（§11.7）は **ビルド済み成果物 [`public/player.js`](public/player.js)** を zip にそのまま埋め込む（[`bundleExporter.ts`](src/runtime/bundleExporter.ts) の `loadPlayerScript`）。`src/player/` または **`src/runtime/`（player が import する範囲＝expression / resolve / DomRenderer 等ほぼ全部）** を変えたら、`public/player.js` を**再ビルドしない限り HTML 書き出しには古い player が乗る**。症状は「動画は出るが、追加した機能（例: expression preset の wiggle）だけ HTML 出力で無音で効かない」。

**mp4 / webm / PNG export と preview は `src/runtime` を直接 import するため player.js 不要。** player.js が関係するのは **HTML bundle export のみ**。

#### エクスプレッション追加時 — 再ビルド要否

| 変更内容 | `npm run build:player` |
|----------|------------------------|
| ユーザー脚本（`scripts/<objectId>/*.js`）のみ | **不要**（zip の `textFiles` に同梱） |
| 既存 `ExprContext` API だけで書く新プリセット脚本（`builtinExpressionPresetScripts.ts` の文字列追加等） | **不要**（export 時に脚本を zip 注入） |
| **ランタイム側** — 評価エンジン・ctx・helper の追加/変更 | **必須** |

ランタイム側の典型例（いずれかを触ったら再ビルド）:

- `src/runtime/expressionEngine.ts`（`ExprContext` / `presetParams` / `resolvePresetParams` 等）
- `src/runtime/exprHelpers.ts`（`wiggle` / `random` 等）
- `src/runtime/resolve.ts`（expression 評価の配線）
- `src/runtime/pulseScaleWave.ts` 等、**エンジンから import される** expression 用ヘルパ
- `src/player/`（`BundlePlayer` 等）

#### エージェント必須 — 実装完了前に自動実行

**Cursor / Claude Code / その他エージェントは、上記「ランタイム側」に該当する編集を行ったセッションでは、タスク完了扱いにする前に必ず `npm run build:player` を実行すること。** ユーザーへの口頭リマインドだけでは不十分（hook は Claude Code 経由のみ・Cursor では効かない）。

手順（implementation-loop Phase 4 と一体）:

1. ランタイム変更のコミット/保存後、**エージェント自身が** `npm run build:player` を実行する（失敗時は修正して再実行）。
2. `public/player.js` が更新されたことを確認する（`playerBuildFreshness` が通る状態）。
3. HTML bundle 経路を触った/ expression ランタイムを触った場合は bundle export 検証も行う。

- **再ビルドコマンド**: `npm run build:player`（`npm run build` にも含まれるが、dev 中は個別に回す）。
- **多層防御（実装済み）**: ① Claude Code hook（[.claude/hooks/rebuild-player-if-needed.mjs](.claude/hooks/rebuild-player-if-needed.mjs)）— Cursor では効かない。② export 直前 dev 鮮度ガード（`PLAYER_FRESHNESS_MARKER`）。③ [test/playerBuildFreshness.test.ts](test/playerBuildFreshness.test.ts)。

---

## 参照

- 仕様書全文: [doc/mafter-effect-spec.md](doc/mafter-effect-spec.md)
- 進捗記録: [progress.md](progress.md)
- prior art: Remotion（React→動画 via headless Chromium）を必ず一読すること
