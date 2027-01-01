/**
 * Unified runtime performance marker and diagnostics (issue #652).
 *
 * Replaces five private copies that wrote `window.__geodePerf`. The legacy
 * object keeps its exact `Record<string, number>` shape for existing benches;
 * in addition this module records a bounded sample history per key, computes
 * P95 / long-tail flags against the project's operation budgets, and exposes
 * an exportable diagnostics object for degraded-device triage.
 */
export interface PerfKeyDiagnostics {
  lastMs: number;
  samples: number[];
  p95Ms: number;
  budgetMs: number | null;
  overBudget: boolean;
}

export type PerfDiagnostics = Record<string, PerfKeyDiagnostics>;

/** Budgets aligned with scripts/verify-frame-budget.ts OPERATION_BUDGET_MS. */
export const PERF_KEY_BUDGET_MS: Readonly<Record<string, number>> = {
  parse: 200,
  searchScan: 100,
  searchScanMs: 100,
  searchEndToEnd: 400,
  previewFirst: 200,
  previewCached: 100,
  metadataIndexMs: 200,
  graphBuildMs: 200,
  switcherFilterMs: 100,
};

const MAX_SAMPLES_PER_KEY = 32;

type PerfGlobal = {
  __geodePerf?: Record<string, number>;
  __adkmPerfDiagnostics?: PerfDiagnostics;
};

function perfGlobal(): PerfGlobal {
  return globalThis as PerfGlobal;
}

function percentile95(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

/** Stash a rounded perf number on `window.__geodePerf` and update diagnostics. */
export function perfMark(key: string, value: number): void {
  const rounded = Math.round(value * 100) / 100;
  const g = perfGlobal();
  g.__geodePerf = { ...g.__geodePerf, [key]: rounded };
  const diag: PerfDiagnostics = g.__adkmPerfDiagnostics ?? {};
  const prev = diag[key];
  const samples = [...(prev?.samples ?? []), rounded].slice(-MAX_SAMPLES_PER_KEY);
  const budgetMs = PERF_KEY_BUDGET_MS[key] ?? null;
  const p95Ms = percentile95(samples);
  diag[key] = {
    lastMs: rounded,
    samples,
    p95Ms,
    budgetMs,
    overBudget: budgetMs !== null && (rounded > budgetMs || p95Ms > budgetMs),
  };
  g.__adkmPerfDiagnostics = diag;
}

/** Snapshot of the current runtime diagnostics (safe to serialize / export). */
export function exportPerfDiagnostics(): PerfDiagnostics {
  const g = perfGlobal();
  return Object.fromEntries(
    Object.entries(g.__adkmPerfDiagnostics ?? {}).map(([key, entry]) => [
      key,
      { ...entry, samples: [...entry.samples] },
    ]),
  );
}

/** Clear recorded diagnostics (tests / new benchmark run). */
export function clearPerfDiagnostics(): void {
  const g = perfGlobal();
  delete g.__adkmPerfDiagnostics;
  delete g.__geodePerf;
}
