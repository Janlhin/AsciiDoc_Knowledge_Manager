#!/usr/bin/env node
/**
 * T-063 / Issue #19 #20 #37 — Node-side layout kernel microbenchmark.
 *
 * This is the only performance check that can run in CI: it exercises the pure
 * TS layout kernel (`src/features/graph/gpu/layout.ts`) in-process, with no
 * DOM, WebGL, Worker or GPU. The browser render/soak benches need a real GPU
 * and stay out of the PR gate (see `docs/t063-bench.adoc` §CI 门禁).
 *
 * What it measures: single-tick wall time on a deterministic synthetic graph
 * (xorshift32, fixed seed), after a short warmup. It does NOT measure Worker
 * offload, SAB/WASM paths or render frames — those belong to the CDP bench.
 *
 * Gate posture (Issue #37): NO LONGER WARN-ONLY. With the committed baseline
 * (`docs/evidence/perf-kernel-baseline.json`) loaded, the gate fails on
 *
 *   - absolute budget breach (100k median > 400 ms / 200k median > 900 ms),
 *   - relative regression: median or p95 worse than the locked baseline by
 *     more than `thresholdPct` (40%) on the same fixture,
 *   - the sanity guard (median >= 1000 ms).
 *
 * The 40% threshold and the budgets are a CROSS-MACHINE TOLERANT tier: the
 * committed entries were locked on an AMD 9800X3D / win32 dev machine, while CI
 * uses ephemeral ubuntu-latest runners. The observed runner-vs-dev delta was
 * +29.54% (200k median) / +11.65% (100k median); the extra ~10pp absorbs runner
 * noise. Anything beyond that band still fails, so this is not warn-only. The
 * 60fps target is a separate manual GPU criterion, see
 * `docs/perf-gate-policy.adoc`.
 *
 * If no baseline is present, the fixture does not match, or --no-baseline is
 * given, the relative check is skipped: the run is `warn` and exits 0, but the
 * JSON still records the comparison and the PR must attach same-fixture
 * before/after evidence. See `docs/perf-gate-policy.adoc` for the acceptance
 * rule (200k p95 budget, 60fps target, downgrade strategy).
 *
 * Usage (entry is the .mjs bootstrap; core is this file):
 *   node scripts/kernel-bench.mjs
 *   node scripts/kernel-bench.mjs --sizes=100000,200000 --ticks=20 --json
 *   node scripts/kernel-bench.mjs --baseline=<path> --json
 *   node scripts/kernel-bench.mjs --ticks=20 --lock-baseline
 *   node scripts/kernel-bench.mjs --lock-baseline --paired-gate --baseline=<ci-ref.json>
 *   node scripts/kernel-bench.mjs --no-baseline --json   # explicit warn-only
 *
 * `--paired-gate` is for CI: it writes a baseline measured from the HEAD^
 * reference tree on the same runner, with a 25% relative threshold and
 * runaway-only absolute guards. Cross-runner CPU variance otherwise swamps
 * the signal (two ubuntu-latest runs differed by 70%+ on the same fixture, as
 * recorded in docs/evidence/perf-kernel-baseline.json).
 *
 * Exit codes: 0 pass/warn; 1 gate fail; 2 bad arguments; 3 runtime failure.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createLayout } from "../src/features/graph/gpu/layout.ts";
import type { GpuEdge, GpuGraph, GpuNode } from "../src/features/graph/gpu/types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(HERE);
const TOOLS_DIR =
  process.env.ADKM_TOOLS_DIR || path.join(REPO_ROOT, "t063-tools");
const DEFAULT_BASELINE = path.join(REPO_ROOT, "docs", "evidence", "perf-kernel-baseline.json");

/* ------------------------------------------------------------------ */
/* CLI                                                                  */
/* ------------------------------------------------------------------ */

function getArgv(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}
function intArg(name: string, fallback: number): number {
  const raw = getArgv(name);
  if (raw == null) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
const sizes = (getArgv("sizes") || "100000,200000")
  .split(",")
  .map((v) => Number(v.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const TICKS = intArg("ticks", 20);
const WARMUP = intArg("warmup", 5);
const SEED = intArg("seed", 20261128);
const JSON_OUT = process.argv.includes("--json");
const LOCK_BASELINE = process.argv.includes("--lock-baseline");
const NO_BASELINE = process.argv.includes("--no-baseline");
// CI-only: generate a baseline measured on the *same runner* from the
// reference tree (HEAD^). Same-runner comparison cancels the huge
// cross-runner CPU/load variance that made a committed dev-machine baseline
// unusable in CI. See docs/perf-gate-policy.adoc.
const PAIRED_GATE = process.argv.includes("--paired-gate");
const BASELINE_PATH = getArgv("baseline") || DEFAULT_BASELINE;
const OUT_DIR = getArgv("out-dir") || path.join(TOOLS_DIR, "p063-bench");

if (sizes.length === 0 || TICKS <= 0 || WARMUP < 0) {
  console.error("参数错误：--sizes 需为正整数列表，--ticks 为正整数，--warmup 非负");
  process.exit(2);
}

/* ------------------------------------------------------------------ */
/* baseline                                                            */
/* ------------------------------------------------------------------ */

interface BaselineEntry {
  nodes: number;
  edges: number;
  medianMs: number;
  p95Ms: number;
  p99Ms?: number;
  low1Ms?: number;
  minMs?: number;
  maxMs?: number;
}

interface Baseline {
  schema: string;
  lockedAt?: string;
  source?: string;
  fixture?: { seed?: number; ticks?: number; warmup?: number; edgesPerNode?: number };
  machine?: Record<string, unknown>;
  thresholdPct?: number;
  absoluteBudgetMs?: Record<string, number>;
  sanityMedianMs?: number;
  calibration?: Record<string, unknown>;
  entries: BaselineEntry[];
}

/** Percent difference between two measured values; null when not comparable. */
function pctDiff(current: number, prior: number): number | null {
  if (!Number.isFinite(prior) || prior === 0 || !Number.isFinite(current)) return null;
  return Math.round(((current - prior) / prior) * 10000) / 100;
}

// Fallbacks apply only when no baseline is loaded (warn mode); keep them in
// sync with the cross-machine tier in docs/evidence/perf-kernel-baseline.json.
const FALLBACK_BUDGET_MS: Record<number, number> = { 100000: 400, 200000: 900 };
const FALLBACK_SANITY_MS = 1000;
const FALLBACK_THRESHOLD_PCT = 40;

// Values written into a same-runner paired baseline. Absolute budgets and
// sanity are only runaway guards there: the meaningful gate is the 25%
// same-runner relative regression check.
const PAIRED_THRESHOLD_PCT = 25;
const PAIRED_BUDGET_MS: Record<number, number> = { 100000: 2000, 200000: 4000 };
const PAIRED_SANITY_MS = 5000;

function loadBaseline(): Baseline | null {
  if (NO_BASELINE || LOCK_BASELINE) return null;
  try {
    const parsed = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
    if (!parsed || !Array.isArray(parsed.entries)) {
      console.error(`[warn] 基线文件格式无效：${BASELINE_PATH}`);
      return null;
    }
    return parsed;
  } catch (e) {
    console.error(`[warn] 无法加载基线 ${BASELINE_PATH}：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

const BASELINE = loadBaseline();
const THRESHOLD_PCT = BASELINE?.thresholdPct ?? FALLBACK_THRESHOLD_PCT;
const SANITY_MS = BASELINE?.sanityMedianMs ?? FALLBACK_SANITY_MS;
const GATE_MODE = BASELINE ? "baseline-regression" : "warn";

/* ------------------------------------------------------------------ */
/* deterministic fixture (same xorshift32 family as the bench hook)     */
/* ------------------------------------------------------------------ */

function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    s >>>= 0;
    return s / 4294967296;
  };
}

function makeGraph(n: number, edgeCount: number, seed: number): GpuGraph {
  const rnd = makeRng(seed);
  const degree = new Array<number>(n).fill(0);
  const nodes: GpuNode[] = [];
  for (let i = 0; i < n; i += 1) {
    nodes.push({ id: `k:node-${i}`, label: `k ${i}`, resolved: true, degree: 0 });
  }
  const edges: GpuEdge[] = [];
  for (let e = 0; e < edgeCount; e += 1) {
    const a = Math.floor(rnd() * n);
    let b = Math.floor(rnd() * n);
    if (b === a) b = (b + 1) % n;
    edges.push({ source: a, target: b, broken: false });
    degree[a] += 1;
    degree[b] += 1;
  }
  for (let i = 0; i < n; i += 1) nodes[i].degree = degree[i];
  return { nodes, edges };
}

/* ------------------------------------------------------------------ */
/* statistics (same definitions as scripts/bench-stats.mjs)             */
/* ------------------------------------------------------------------ */

interface TickSummary {
  count: number;
  medianMs: number;
  p95Ms: number;
  p99Ms: number;
  low1Ms: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
}

function summarizeTicks(samples: number[]): TickSummary {
  const n = samples.length;
  if (n === 0) {
    return { count: 0, medianMs: 0, p95Ms: 0, p99Ms: 0, low1Ms: 0, meanMs: 0, minMs: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const q = (p: number): number =>
    sorted[Math.min(n - 1, Math.max(0, Math.round((n - 1) * p)))];
  const k = Math.max(1, Math.ceil(n / 100));
  const worst = sorted.slice(n - k);
  const low1Ms = worst.reduce((sum, v) => sum + v, 0) / k;
  const mean = sorted.reduce((sum, v) => sum + v, 0) / n;
  const r2 = (v: number): number => Math.round(v * 100) / 100;
  return {
    count: n,
    medianMs: r2(q(0.5)),
    p95Ms: r2(q(0.95)),
    p99Ms: r2(q(0.99)),
    low1Ms: r2(low1Ms),
    meanMs: r2(mean),
    minMs: r2(sorted[0]),
    maxMs: r2(sorted[n - 1]),
  };
}

interface BaselineComparison {
  fixtureMatch: boolean;
  reason?: string;
  baseMedianMs: number | null;
  baseP95Ms: number | null;
  medianDiffPct: number | null;
  p95DiffPct: number | null;
  thresholdPct: number;
  verdict: "pass" | "fail" | "skipped";
}

function compareWithBaseline(nodes: number, edges: number, summary: TickSummary): BaselineComparison {
  const base: BaselineComparison = {
    fixtureMatch: false,
    baseMedianMs: null,
    baseP95Ms: null,
    medianDiffPct: null,
    p95DiffPct: null,
    thresholdPct: THRESHOLD_PCT,
    verdict: "skipped",
  };
  if (!BASELINE) return { ...base, reason: "no baseline loaded (--no-baseline / --lock-baseline / file missing)" };

  const f = BASELINE.fixture || {};
  const fixtureOk =
    (f.seed == null || f.seed === SEED) &&
    (f.ticks == null || f.ticks === TICKS) &&
    (f.warmup == null || f.warmup === WARMUP) &&
    (f.edgesPerNode == null || f.edgesPerNode === 2);
  const entry = BASELINE.entries.find((e) => e.nodes === nodes && e.edges === edges);
  if (!fixtureOk) return { ...base, reason: "fixture mismatch (seed/ticks/warmup/edges)" };
  if (!entry) return { ...base, reason: `no locked entry for nodes=${nodes} edges=${edges}` };

  const medianDiff = pctDiff(summary.medianMs, entry.medianMs);
  const p95Diff = pctDiff(summary.p95Ms, entry.p95Ms);
  const regression =
    (medianDiff != null && medianDiff > THRESHOLD_PCT) ||
    (p95Diff != null && p95Diff > THRESHOLD_PCT);
  return {
    fixtureMatch: true,
    baseMedianMs: entry.medianMs,
    baseP95Ms: entry.p95Ms,
    medianDiffPct: medianDiff,
    p95DiffPct: p95Diff,
    thresholdPct: THRESHOLD_PCT,
    verdict: regression ? "fail" : "pass",
  };
}

function gitHead(): { commit: string; subject: string } {
  try {
    const head = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" });
    const subject = spawnSync("git", ["-C", REPO_ROOT, "log", "-1", "--format=%s"], { encoding: "utf8" });
    return { commit: (head.stdout || "").trim() || "unknown", subject: (subject.stdout || "").trim() };
  } catch {
    return { commit: "unknown", subject: "" };
  }
}

interface SizeResult {
  nodes: number;
  edges: number;
  seed: number;
  warmup: number;
  ticks: number;
  summary: TickSummary;
  gate: {
    mode: "baseline-regression" | "warn";
    failEnabled: boolean;
    status: "ok" | "warn" | "fail";
    checks: string[];
    baselineComparison: BaselineComparison;
  };
}

function benchSize(nodes: number): SizeResult {
  const edges = nodes * 2;
  const graph = makeGraph(nodes, edges, SEED);
  const layout = createLayout(graph);

  for (let i = 0; i < WARMUP; i += 1) layout.step();

  const samples: number[] = [];
  for (let i = 0; i < TICKS; i += 1) {
    const t0 = performance.now();
    layout.step();
    samples.push(performance.now() - t0);
  }

  const summary = summarizeTicks(samples);
  const comparison = compareWithBaseline(nodes, edges, summary);
  const failEnabled = GATE_MODE === "baseline-regression";
  const checks: string[] = [];
  let status: SizeResult["gate"]["status"] = "ok";

  if (summary.medianMs >= SANITY_MS) {
    status = failEnabled ? "fail" : "warn";
    checks.push(`median ${summary.medianMs}ms ≥ sanity guard ${SANITY_MS}ms`);
  } else {
    const budget = BASELINE?.absoluteBudgetMs?.[String(nodes)] ?? FALLBACK_BUDGET_MS[nodes];
    if (budget != null && summary.medianMs > budget) {
      status = failEnabled ? "fail" : "warn";
      checks.push(`median ${summary.medianMs}ms > absolute budget ${budget}ms`);
    } else if (comparison.verdict === "fail") {
      status = failEnabled ? "fail" : "warn";
      checks.push(
        `regression: median ${comparison.medianDiffPct}% / p95 ${comparison.p95DiffPct}% ` +
          `> ${THRESHOLD_PCT}% vs locked baseline`,
      );
    } else if (comparison.verdict === "skipped") {
      status = "warn";
      checks.push(
        `no comparable locked baseline (${comparison.reason ?? "unknown"}); ` +
          `PR must attach same-fixture before/after JSON`,
      );
    }
  }

  return {
    nodes,
    edges,
    seed: SEED,
    warmup: WARMUP,
    ticks: TICKS,
    summary,
    gate: { mode: GATE_MODE, failEnabled, status, checks, baselineComparison: comparison },
  };
}

/** Produce a baseline JSON from the just-measured results (opt-in, not gated). */
function writeBaseline(results: SizeResult[]): void {
  const paired = PAIRED_GATE && LOCK_BASELINE;
  const baseline: Baseline = {
    schema: "t063-kernel-baseline/v1",
    lockedAt: new Date().toISOString(),
    source: paired
      ? `kernel-bench --lock-baseline --paired-gate on ${gitHead().commit} (reference tree HEAD^)`
      : `kernel-bench --lock-baseline on ${gitHead().commit}`,
    fixture: { seed: SEED, ticks: TICKS, warmup: WARMUP, edgesPerNode: 2 },
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      logicalCores: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
    },
    thresholdPct: paired ? PAIRED_THRESHOLD_PCT : THRESHOLD_PCT,
    absoluteBudgetMs: paired
      ? { ...PAIRED_BUDGET_MS }
      : (Object.fromEntries(
          Object.entries(BASELINE?.absoluteBudgetMs ?? FALLBACK_BUDGET_MS),
        ) as Record<string, number>),
    sanityMedianMs: paired ? PAIRED_SANITY_MS : SANITY_MS,
    calibration: paired
      ? {
          tier: "same-runner-paired",
          reason:
            "measured from the HEAD^ reference tree on this exact runner, immediately before the PR run; machine variance cancels out",
          thresholdBasis: "25% same-runner relative regression; cross-runner variance is not part of this comparison",
          budgetBasis: "absolute budgets/sanity are runaway guards only; the paired relative check is the real gate",
        }
      : undefined,
    entries: results.map((r) => ({
      nodes: r.nodes,
      edges: r.edges,
      medianMs: r.summary.medianMs,
      p95Ms: r.summary.p95Ms,
      p99Ms: r.summary.p99Ms,
      low1Ms: r.summary.low1Ms,
      minMs: r.summary.minMs,
      maxMs: r.summary.maxMs,
    })),
  };
  mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2), "utf8");
  console.log(`baseline locked: ${BASELINE_PATH}`);
}

function main(): void {
  const results = sizes.map(benchSize);

  if (LOCK_BASELINE) {
    writeBaseline(results);
    return;
  }

  const report = {
    schema: "t063-kernel-bench/v2",
    timestamp: new Date().toISOString(),
    commandLine: process.argv.join(" "),
    repo: { root: REPO_ROOT, git: gitHead() },
    baseline: BASELINE
      ? {
          path: BASELINE_PATH,
          schema: BASELINE.schema,
          lockedAt: BASELINE.lockedAt ?? null,
          source: BASELINE.source ?? null,
          thresholdPct: THRESHOLD_PCT,
          calibration: BASELINE.calibration ?? null,
        }
      : { path: BASELINE_PATH, loaded: false, mode: "warn" },
    machine: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      logicalCores: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
    },
    gate: {
      mode: GATE_MODE,
      failEnabled: GATE_MODE === "baseline-regression",
      thresholdPct: THRESHOLD_PCT,
      status: results.some((r) => r.gate.status === "fail")
        ? "fail"
        : results.some((r) => r.gate.status === "warn")
          ? "warn"
          : "ok",
    },
    results,
  };

  if (JSON_OUT) {
    mkdirSync(OUT_DIR, { recursive: true });
    for (const r of results) {
      const file = path.join(OUT_DIR, `kernel-${r.nodes}.json`);
      writeFileSync(file, JSON.stringify(report, null, 2), "utf8");
      console.log(`kernel report: ${file}`);
    }
  }

  console.log(`kernel-bench (Node, pure TS kernel; ${GATE_MODE})`);
  for (const r of results) {
    const s = r.summary;
    const cmp = r.gate.baselineComparison;
    console.log(
      `nodes=${r.nodes} edges=${r.edges} ticks=${r.ticks} ` +
        `median=${s.medianMs}ms p95=${s.p95Ms}ms p99=${s.p99Ms}ms low1=${s.low1Ms}ms ` +
        `min=${s.minMs} max=${s.maxMs} [${r.gate.status}]`,
    );
    if (cmp.fixtureMatch) {
      console.log(
        `  baseline median=${cmp.baseMedianMs}ms p95=${cmp.baseP95Ms}ms ` +
          `medianDiff=${cmp.medianDiffPct}% p95Diff=${cmp.p95DiffPct}% verdict=${cmp.verdict}`,
      );
    }
    for (const check of r.gate.checks) console.log(`  [${r.gate.status}] ${check}`);
  }

  if (report.gate.status === "fail") process.exitCode = 1;
}

main();
