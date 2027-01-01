import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@core": fileURLToPath(new URL("./src/core", import.meta.url)),
      "@features": fileURLToPath(new URL("./src/features", import.meta.url)),
      "@app": fileURLToPath(new URL("./src/app", import.meta.url)),
      "@compat": fileURLToPath(new URL("./src/compat", import.meta.url)),
    },
  },
  clearScreen: false,
  // Issue #375: unsigned local builds have no release/update artifact chain
  // (#152/#154). Only signed release builds opt in via ADKM_RELEASE_BUILD=true.
  define: {
    __ADKM_RELEASE_BUILD__: JSON.stringify(process.env.ADKM_RELEASE_BUILD === "true"),
  },
  test: {
    // test:coverage（package.json）有意排除 tests/gpu-graph-layout.test.ts：v8 插桩下会触碰 30s 超时；理由 / 引用 / 回补条件见 DECISIONS.adoc D-054 与 docs/exemptions.adoc（#693）。
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.d.ts", "src/**/*.scss"],
      reporters: ["text", "html", "json-summary"],
      reportOnFailure: true,
      // 只升不降（#208 / D-057）：2026-12-29 实测 37.41/35.71/29.70/29.25，门槛取实测 − ~2。
      // 下调会被 scripts/verify-coverage-ratchet.ts 拦下；收紧时同步追加 RATCHET_HISTORY。
      thresholds: {
        lines: 35,
        statements: 33,
        functions: 27,
        branches: 27,
      },
    },
  },
  // SAB needs a cross-origin isolated context: COOP + COEP on dev and preview.
  // The app bundles all assets same-origin (no CDN / cross-origin embeds), so
  // `require-corp` does not break any existing resource.
  server: {
    port: 1420,
    strictPort: true,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  preview: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
  },
  build: {
    target: "es2022",
    outDir: "dist",
  },
});
