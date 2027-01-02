import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { registerBuiltinFonts } from "./runtime/builtinFonts";
import { gpu78QaFlags } from "./editor/gpu78QaFlags";
import { publicAssetUrl } from "./runtime/publicAssetUrl";

const qaFlags = gpu78QaFlags(location.search);
if (qaFlags) Object.assign(globalThis, qaFlags);

// §26.3.2 同梱フォント（Noto Sans / Noto Sans JP）を登録。preview と
// 同一 document で走る WebCodecs/PNG export 双方をこの 1 回でカバーする。
registerBuiltinFonts(publicAssetUrl("fonts"));

const root = document.getElementById("root");
if (!root) throw new Error("root element not found");

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
