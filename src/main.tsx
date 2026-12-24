import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { registerBuiltinFonts } from "./runtime/builtinFonts";
import { publicAssetUrl } from "./runtime/publicAssetUrl";

// §26.3.2 同梱フォント（Noto Sans / Noto Sans JP）を登録。preview と
// 同一 document で走る WebCodecs/PNG export 双方をこの 1 回でカバーする。
registerBuiltinFonts(publicAssetUrl("fonts"));

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");

// 実機 GPU ベンチ（`/?bench=gpu`）。編集画面を開かないので、保存済みプロジェクトには触れない。
if (new URLSearchParams(location.search).get("bench") === "gpu") {
  void import("./bench/gpuBench").then((m) => m.runGpuBench(root, location.search));
} else {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
