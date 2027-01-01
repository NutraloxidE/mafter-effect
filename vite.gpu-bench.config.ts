import { defineConfig } from "vite";
export default defineConfig({
  publicDir: false,
  define: { __APP_VERSION__: JSON.stringify("issue-78-gpu-bench") },
  build: { outDir: "dist-gpu-bench", rollupOptions: { input: "gpu-bench.html" } },
});
