/**
 * Frame-budget gate for UI motion, GPU rendering and new format/query ceilings.
 *
 * Zero new dependencies. With no `--input`, checks that the documented budgets
 * and the existing regression red lines have not drifted. With `--input`,
 * evaluates one or more benchmark records (as produced by HUD / gpu-bench=1 or
 * a local harness) against the same budgets:
 *
 *   node scripts/verify-frame-budget.ts --input=<bench.json> [--json]
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

export const FRAME_BUDGET = {
  targetP95Ms: 12,
  hardLineP95Ms: 16.7,
  /** 60 FPS budget (16.67 ms) and 120 FPS budget (8.33 ms), issue #649. */
  budget60FpsMs: 16.67,
  budget120FpsMs: 8.33,
  maxJitterStdDevMs: 4,
  accepted200kP95Ms: 20,
  uiMainThreadMs: 8,
  regressionCiPct: 25,
  regressionLocalPct: 40,
} as const;

export const OPERATION_BUDGET_MS = {
  parse: 200,
  searchScan: 100,
  searchEndToEnd: 400,
  previewFirst: 200,
  previewCached: 100,
} as const;

export type OperationKind = keyof typeof OPERATION_BUDGET_MS;
export type BudgetStatus = "pass" | "warn" | "fail";

export interface BenchEntry {
  name?: string;
  nodes?: number;
  p95Ms?: number;
  medianMs?: number;
  p99Ms?: number;
  /** raw rAF interval samples in ms; p95 is derived when p95Ms is absent */
  samples?: number[];
  /** main-thread time spent submitting one animated frame */
  mainThreadMs?: number;
  /** capability tier (S / A / B / C) */
  tier?: string;
  /** display refresh rate; 120 engages the 8.33 ms 120 FPS budget (#649) */
  refreshHz?: number;
  /** whether high-cost visual effects were degraded or disabled */
  effectsDegraded?: boolean;
  kind?: OperationKind;
  /** observed duration for an operation-kind entry */
  ms?: number;
}

export interface FrameMetrics {
  sampleCount: number;
  avgFps: number;
  /** 1% Low FPS = 1000 / mean of the slowest 1% frames (at least one frame). */
  onePercentLowFps: number;
  p95Ms: number;
  p99Ms: number;
  /** Frame-time standard deviation (jitter). */
  jitterMs: number;
  budget60: BudgetStatus;
  budget120: BudgetStatus;
  longTailFail: boolean;
}

export interface BudgetVerdict {
  status: BudgetStatus;
  reasons: string[];
  p95Ms?: number;
  metrics?: FrameMetrics;
}

/** Nearest-rank percentile over finite numeric samples. */
export function percentile(samples: readonly number[], q: number): number {
  const finite = samples.filter((n) => Number.isFinite(n) && n >= 0);
  if (finite.length === 0) return 0;
  const sorted = [...finite].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index] ?? 0;
}

/** Compute average FPS, 1% Low FPS, P95/P99, jitter and 60/120 FPS verdicts
 *  from raw frame-time samples (issue #649). */
export function summarizeFrameSamples(samples: readonly number[]): FrameMetrics {
  const finite = samples.filter((n) => Number.isFinite(n) && n > 0 && n < 1000);
  if (finite.length === 0) {
    return {
      sampleCount: 0,
      avgFps: 0,
      onePercentLowFps: 0,
      p95Ms: 0,
      p99Ms: 0,
      jitterMs: 0,
      budget60: "pass",
      budget120: "pass",
      longTailFail: false,
    };
  }
  const sorted = [...finite].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const worstCount = Math.max(1, Math.ceil(sorted.length * 0.01));
  const worstMean = sorted.slice(-worstCount).reduce((a, b) => a + b, 0) / worstCount;
  const variance = sorted.reduce((a, b) => a + (b - mean) ** 2, 0) / sorted.length;
  const p95Ms = percentile(finite, 0.95);
  const p99Ms = percentile(finite, 0.99);
  // 1% Low frame time (mean of the slowest 1% frames) catches rare long tails
  // that nearest-rank P99 can miss on small sample counts.
  const tailMs = worstMean;
  const longTailFail = tailMs > FRAME_BUDGET.budget60FpsMs;
  return {
    sampleCount: sorted.length,
    avgFps: 1000 / mean,
    onePercentLowFps: 1000 / worstMean,
    p95Ms,
    p99Ms,
    jitterMs: Math.sqrt(variance),
    budget60: p95Ms <= FRAME_BUDGET.budget60FpsMs && !longTailFail ? "pass" : "fail",
    budget120: p95Ms <= FRAME_BUDGET.budget120FpsMs && tailMs <= FRAME_BUDGET.budget120FpsMs
      ? "pass"
      : "warn",
    longTailFail,
  };
}

/** Ensure the documented budgets and existing regression gates are intact. */
export function checkPolicyDrift(
  policyDoc: string,
  workflow?: string,
  baselineJson?: string,
): string[] {
  const problems: string[] = [];
  const required: readonly [RegExp, string][] = [
    [/12\s*ms/, "target p95 12 ms"],
    [/16\.7\s*ms/, "hard line 16.7 ms"],
    [/20\s*ms/, "200k accepted budget 20 ms"],
    [/<\s*8\s*ms/, "UI main-thread 8 ms"],
    [/>\s*25%/, "CI regression 25%"],
    [/>\s*40%/, "local regression 40%"],
    [/≤\s*200\s*ms/, "parse ceiling 200 ms"],
    [/≤\s*100\s*ms/, "search scan ceiling 100 ms"],
    [/≤\s*400\s*ms/, "search end-to-end ceiling 400 ms"],
  ];
  for (const [pattern, label] of required) {
    if (!pattern.test(policyDoc)) problems.push(`policy missing ${label}`);
  }
  if (workflow !== undefined && !/>\s*25%/.test(workflow)) {
    problems.push("perf.yml regression red line > 25% was removed");
  }
  if (baselineJson !== undefined && !/"thresholdPct"\s*:\s*40\b/.test(baselineJson)) {
    problems.push("local baseline thresholdPct 40 was lowered");
  }
  return problems;
}

function worse(a: BudgetStatus, b: BudgetStatus): BudgetStatus {
  if (a === "fail" || b === "fail") return "fail";
  if (a === "warn" || b === "warn") return "warn";
  return "pass";
}

/** Judge a single benchmark entry. Fail dominates warn, warn dominates pass. */
export function evaluateBenchEntry(entry: BenchEntry): BudgetVerdict {
  let status: BudgetStatus = "pass";
  const reasons: string[] = [];
  const fail = (msg: string) => {
    status = "fail";
    reasons.push(msg);
  };
  const warn = (msg: string) => {
    if (status !== "fail") status = "warn";
    reasons.push(msg);
  };

  if (entry.kind !== undefined) {
    const limit = OPERATION_BUDGET_MS[entry.kind];
    if (limit === undefined) {
      fail(`unknown operation kind: ${String(entry.kind)}`);
    } else if (entry.ms !== undefined && entry.ms > limit) {
      fail(`${entry.kind} latency ${entry.ms} ms exceeds ${limit} ms ceiling`);
    }
  }

  if (entry.mainThreadMs !== undefined && entry.mainThreadMs > FRAME_BUDGET.uiMainThreadMs) {
    fail(
      `main-thread frame ${entry.mainThreadMs} ms exceeds ${FRAME_BUDGET.uiMainThreadMs} ms budget`,
    );
  }
  if (entry.tier === "C" && entry.effectsDegraded === false) {
    fail("lowest capability tier must degrade visual effects automatically");
  }

  const metrics = entry.samples !== undefined && entry.samples.length > 0
    ? summarizeFrameSamples(entry.samples)
    : undefined;
  if (metrics !== undefined) {
    if (metrics.longTailFail) {
      fail(`1% Low frame time ${(1000 / metrics.onePercentLowFps).toFixed(2)} ms long tail exceeds ${FRAME_BUDGET.budget60FpsMs} ms 60 FPS budget`);
    }
    if (entry.refreshHz === 120 && metrics.budget120 === "warn") {
      warn(`p95 ${metrics.p95Ms.toFixed(2)} ms / 1% Low ${(1000 / metrics.onePercentLowFps).toFixed(2)} ms above ${FRAME_BUDGET.budget120FpsMs} ms 120 FPS budget`);
    }
    if (metrics.jitterMs > FRAME_BUDGET.maxJitterStdDevMs) {
      warn(`frame-time jitter ${metrics.jitterMs.toFixed(2)} ms exceeds ${FRAME_BUDGET.maxJitterStdDevMs} ms`);
    }
  }

  const p95Ms = entry.p95Ms ?? metrics?.p95Ms;

  if (p95Ms !== undefined) {
    if (p95Ms > FRAME_BUDGET.accepted200kP95Ms) {
      fail(`p95 ${p95Ms.toFixed(2)} ms exceeds ${FRAME_BUDGET.accepted200kP95Ms} ms absolute ceiling`);
    } else if (p95Ms > FRAME_BUDGET.hardLineP95Ms) {
      const isAccepted200k = (entry.nodes ?? 0) >= 200_000;
      if (isAccepted200k) {
        warn(`p95 ${p95Ms.toFixed(2)} ms inside 200k accepted budget; record degradation strategy`);
      } else {
        fail(`p95 ${p95Ms.toFixed(2)} ms exceeds ${FRAME_BUDGET.hardLineP95Ms} ms hard line`);
      }
    } else if (p95Ms > FRAME_BUDGET.targetP95Ms) {
      warn(`p95 ${p95Ms.toFixed(2)} ms above ${FRAME_BUDGET.targetP95Ms} ms target, within hard line`);
    }
  }
  return { status, reasons, p95Ms, metrics };
}

export function normalizeEntries(input: unknown): BenchEntry[] {
  if (Array.isArray(input)) return input as BenchEntry[];
  if (typeof input === "object" && input !== null) {
    const obj = input as Record<string, unknown>;
    if (Array.isArray(obj.entries)) return obj.entries as BenchEntry[];
    return [obj as BenchEntry];
  }
  throw new Error("benchmark input must be an object or array of objects");
}

export function evaluateBenchInput(input: unknown): BudgetVerdict {
  const entries = normalizeEntries(input);
  if (entries.length === 0) throw new Error("benchmark input contains no entries");
  const reasons: string[] = [];
  let status: BudgetStatus = "pass";
  let p95Ms: number | undefined;
  entries.forEach((entry, i) => {
    const label = entry.name ?? `entry-${i}`;
    const verdict = evaluateBenchEntry(entry);
    status = worse(status, verdict.status);
    if (verdict.p95Ms !== undefined && (p95Ms === undefined || verdict.p95Ms > p95Ms)) {
      p95Ms = verdict.p95Ms;
    }
    for (const reason of verdict.reasons) reasons.push(`${label}: ${reason}`);
  });
  return { status, reasons, p95Ms };
}

function main(argv: string[]): number {
  const getArg = (name: string) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit?.slice(name.length + 3);
  };
  const json = argv.includes("--json");
  const policyPath = getArg("policy") ?? `${ROOT}/docs/perf-gate-policy.adoc`;
  const inputPath = getArg("input");

  try {
    const policyDoc = readFileSync(policyPath, "utf8");
    const workflowPath = `${ROOT}/.github/workflows/perf.yml`;
    let workflow: string | undefined;
    let baseline: string | undefined;
    try {
      workflow = readFileSync(workflowPath, "utf8");
    } catch {
      // allow standalone invocation outside the repository root
    }
    try {
      baseline = readFileSync(`${ROOT}/docs/evidence/perf-kernel-baseline.json`, "utf8");
    } catch {
      // baseline file is optional for policy drift checks
    }
    const drift = checkPolicyDrift(policyDoc, workflow, baseline);
    const verdict: BudgetVerdict = inputPath
      ? evaluateBenchInput(JSON.parse(readFileSync(inputPath, "utf8")) as unknown)
      : { status: drift.length === 0 ? "pass" : "fail", reasons: drift };
    const allReasons = [...drift, ...verdict.reasons];
    const output = {
      status: drift.length > 0 ? "fail" : verdict.status,
      mode: inputPath ? "bench-input" : "policy-drift",
      reasons: allReasons,
      budgets: FRAME_BUDGET,
    };
    if (json) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      process.stdout.write(
        `frame-budget: ${output.status} (${output.mode})${allReasons.length ? ` — ${allReasons.join("; ")}` : ""}\n`,
      );
    }
    return output.status === "fail" ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`frame-budget: fail — ${message}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
