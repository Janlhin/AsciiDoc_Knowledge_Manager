#!/usr/bin/env node
/**
 * Build guard for the layout pool worker.
 *
 * `new Worker(new URL("./pool-worker.ts", import.meta.url), ...)` is the only
 * shape Vite statically recognises as a worker entry. When the URL is built in
 * a variable first, Vite still emits the bare `.ts` as an asset, the packaged
 * app 404s it, the pool never spawns and the graph silently degrades to tier C.
 *
 * This guard fails the build when `dist/assets` holds `pool-worker*.ts` (not
 * compiled) or no compiled `pool-worker*.js` chunk at all.
 *
 * Usage: node scripts/check-worker-assets.mjs [dist-dir]
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const distDir = path.resolve(process.argv[2] ?? "dist");
const assetsDir = path.join(distDir, "assets");

if (!existsSync(assetsDir)) {
  console.error(`[worker-assets] missing ${assetsDir}; run the vite build first`);
  process.exit(1);
}

const files = readdirSync(assetsDir);
const compiled = files.filter((f) => /^pool-worker.*\.js$/.test(f));
const rawSource = files.filter((f) => /^pool-worker.*\.ts$/.test(f));

if (rawSource.length > 0) {
  console.error(
    `[worker-assets] raw worker source shipped instead of a compiled chunk: ${rawSource.join(", ")}\n` +
      "  keep `new Worker(new URL(\"./pool-worker.ts\", import.meta.url), { type: \"module\" })` as one literal expression",
  );
  process.exit(1);
}

if (compiled.length === 0) {
  console.error(
    `[worker-assets] no compiled pool-worker chunk in ${assetsDir}; ` +
      "the pool would fall back to the main-thread layout at runtime",
  );
  process.exit(1);
}

console.log(`[worker-assets] ok: ${compiled.join(", ")}`);
