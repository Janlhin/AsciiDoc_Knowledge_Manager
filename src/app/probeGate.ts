/**
 * #407 — build-time gate for E2E probes and `window.geode`.
 *
 * The 90 `window.__geode*` hooks installed by `src/main.tsx` can write directly
 * to the vault (rename, merge, explorer move, backup, …), bypassing UI
 * confirmations and flush ordering. They are test scaffolding for WebView2 E2E
 * (no CDP), not a production API:
 *
 * - dev server (`import.meta.env.DEV`): enabled, so browser E2E / calibration
 *   keeps working unchanged;
 * - production build: disabled unless explicitly built with
 *   `VITE_ENABLE_PROBES=1` (only for CDP-driven release E2E / perf harnesses).
 *
 * Vite statically replaces `import.meta.env.DEV` and `import.meta.env.VITE_*`,
 * so the `if (PROBES_ENABLED)` branch is eliminated from the default production
 * bundle along with the probe functions and their exclusive imports.
 */
export interface ProbeEnv {
  readonly DEV?: boolean;
  readonly VITE_ENABLE_PROBES?: string;
}

export function shouldEnableProbes(env: ProbeEnv): boolean {
  return env.DEV === true || env.VITE_ENABLE_PROBES === "1";
}
