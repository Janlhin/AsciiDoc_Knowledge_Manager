/**
 * Pure report, threshold and parsing logic for the desktop end-to-end
 * performance benchmark. No I/O, no app-specific imports: the runner gathers
 * measurements from a real desktop build and this module judges them.
 *
 * Every metric is either `pass` (a real measurement within budget), `fail`
 * (a real measurement above budget), or `not_run` (no measurement, with a
 * reason). An absent probe is never turned into a number, and a synthetic
 * in-memory number is never labelled as an end-to-end measurement.
 */

export type MetricId =
  | "coldStart"
  | "firstIndex1000"
  | "incrementalIndex"
  | "fullAudit1000"
  | "graph500Interaction"
  | "residentMemory";

export type MetricStatus = "pass" | "fail" | "not_run";
export type RunProfile = "cold" | "hot";

export interface MetricBudget {
  readonly id: MetricId;
  readonly label: string;
  readonly limit: number;
  readonly unit: "ms" | "MB";
  /** Optional secondary limit (e.g. pick latency alongside frame time). */
  readonly secondaryLimit?: number;
  readonly secondaryLabel?: string;
  readonly probe: string;
  readonly requirement: string;
}

export const METRIC_BUDGETS: readonly MetricBudget[] = [
  {
    id: "coldStart",
    label: "空工作区冷启动",
    limit: 3000,
    unit: "ms",
    probe: "进程启动到应用外壳与标签栏可交互（CDP + DOM 探针）",
    requirement: "需提供空的 --cold-vault 目录，且自行启动可执行文件",
  },
  {
    id: "firstIndex1000",
    label: "首次索引 1,000 篇",
    limit: 30000,
    unit: "ms",
    probe: "应用内元数据索引耗时（无持久化缓存命中）",
    requirement: "真实磁盘 vault 至少 1,000 篇可索引文档，且无持久化索引缓存",
  },
  {
    id: "incrementalIndex",
    label: "单文件增量索引",
    limit: 200,
    unit: "ms",
    probe: "真实文件写入到索引更新完成（文件监听 + 单篇重解析）",
    requirement: "需显式授权写入真实 vault（--allow-vault-write）",
  },
  {
    id: "fullAudit1000",
    label: "全量引用校验 1,000 篇",
    limit: 5000,
    unit: "ms",
    probe: "从触发校验到报告覆盖全部文档（含 UI 与磁盘读取）",
    requirement: "真实磁盘 vault 至少 1,000 篇可索引文档",
  },
  {
    id: "graph500Interaction",
    label: "500 节点图谱交互帧",
    limit: 16.7,
    unit: "ms",
    secondaryLimit: 200,
    secondaryLabel: "拾取延迟",
    probe: "真实图谱交互期间渲染帧 p95 与节点拾取延迟",
    requirement: "真实图谱节点数落在 500 ± 10% 且 WebGL 可用",
  },
  {
    id: "residentMemory",
    label: "常驻内存 1,000 篇",
    limit: 500,
    unit: "MB",
    probe: "应用进程树 OS WorkingSet64 合计（含启动进程本身及 WebView2 子进程）",
    requirement: "真实磁盘 vault 至少 1,000 篇可索引文档，且 OS 进程探针可用",
  },
];

export const METRIC_IDS: readonly MetricId[] = METRIC_BUDGETS.map((b) => b.id);
export const REPORT_SCHEMA = "adkm-perf-e2e/1";

/** Corpus facts gathered from the real vault on disk, never fabricated. */
export interface CorpusSpec {
  vaultPath: string;
  indexableDocs: number;
  adocDocs: number;
  mdDocs: number;
  totalBytes: number;
  meanBytes: number;
  maxBytes: number;
  chineseChars: number;
  includeDocs: number;
  maxIncludeDepth: number;
  skippedLargeFiles: number;
}

export interface MachineSpec {
  os: string;
  arch: string;
  cpu: string;
  cpuCores: number;
  totalMemoryMb: number;
  node: string;
  webview2: string | null;
  gpuRenderer: string | null;
  screen: string | null;
  powershell: string | null;
}

export interface MetricInput {
  id: MetricId;
  profile: RunProfile | "both";
  /** Main measured value; null means the probe did not run. */
  value: number | null;
  /** Secondary measured value (e.g. pick latency); null when unavailable. */
  secondaryValue?: number | null;
  /** Reason required when value is null; ignored otherwise. */
  reason?: string;
  sampleCount?: number;
  details?: Record<string, unknown>;
}

export interface MetricMeasurement {
  id: MetricId;
  label: string;
  profile: RunProfile | "both";
  value: number | null;
  secondaryValue: number | null;
  limit: number;
  unit: "ms" | "MB";
  status: MetricStatus;
  reason: string | null;
  sampleCount: number | null;
  details: Record<string, unknown>;
}

export interface ReportSummary {
  measured: number;
  pass: number;
  fail: number;
  notRun: number;
  unmeasuredReasons: string[];
}

/** Identity and build profile of the measured executable (issue #646). */
export interface BinaryInfo {
  sha256: string | null;
  sizeBytes: number | null;
  modifiedAt: string | null;
  profile: "release" | "fast" | "unknown";
  /** Fast-build artifacts are not comparable to release baselines. */
  comparableToBaseline: boolean;
  buildNotes: string[];
}

export interface PerfE2EReport {
  schema: typeof REPORT_SCHEMA;
  generatedAt: string;
  mode: "measured" | "partial" | "not_run";
  exe: string | null;
  binary?: BinaryInfo;
  vault: string | null;
  coldVault: string | null;
  port: number;
  attach: boolean;
  machine: MachineSpec;
  corpus: CorpusSpec | null;
  metrics: MetricMeasurement[];
  summary: ReportSummary;
  environmentNotes: string[];
}

export interface BuildReportInput {
  generatedAt?: string;
  exe: string | null;
  binary?: BinaryInfo;
  vault: string | null;
  coldVault?: string | null;
  port: number;
  attach: boolean;
  machine: MachineSpec;
  corpus: CorpusSpec | null;
  measurements: Partial<Record<MetricId, MetricInput>>;
  environmentNotes?: string[];
}

export function budgetOf(id: MetricId): MetricBudget {
  const found = METRIC_BUDGETS.find((b) => b.id === id);
  if (found === undefined) throw new Error(`unknown metric: ${id}`);
  return found;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Judge one metric. A missing or invalid value is always `not_run`. */
export function judgeMetric(input: MetricInput): MetricMeasurement {
  const budget = budgetOf(input.id);
  const base: MetricMeasurement = {
    id: input.id,
    label: budget.label,
    profile: input.profile,
    value: null,
    secondaryValue: null,
    limit: budget.limit,
    unit: budget.unit,
    status: "not_run",
    reason: input.reason?.trim() || "未执行：缺少真实测量值",
    sampleCount: input.sampleCount ?? null,
    details: input.details ?? {},
  };

  if (!isFiniteNonNegative(input.value)) {
    return base;
  }

  base.value = round2(input.value);
  if (isFiniteNonNegative(input.secondaryValue)) {
    base.secondaryValue = round2(input.secondaryValue);
  }

  const reasons: string[] = [];
  if (base.value > budget.limit) {
    reasons.push(`实测 ${base.value} ${budget.unit} > 阈值 ${budget.limit} ${budget.unit}`);
  }
  if (
    budget.secondaryLimit !== undefined &&
    base.secondaryValue !== null &&
    base.secondaryValue > budget.secondaryLimit
  ) {
    reasons.push(
      `${budget.secondaryLabel ?? "附属指标"} ${base.secondaryValue} ms > 阈值 ${budget.secondaryLimit} ms`,
    );
  }

  base.status = reasons.length === 0 ? "pass" : "fail";
  base.reason = reasons.length === 0 ? null : reasons.join("；");
  return base;
}

/** Corpus-derived blockers, so the runner never judges a metric on a wrong fixture. */
export function corpusBlockers(corpus: CorpusSpec | null): Partial<Record<MetricId, string>> {
  if (corpus === null) {
    return {
      firstIndex1000: "未执行：无法读取真实 vault 语料",
      incrementalIndex: "未执行：无法读取真实 vault 语料",
      fullAudit1000: "未执行：无法读取真实 vault 语料",
      graph500Interaction: "未执行：无法读取真实 vault 语料",
      residentMemory: "未执行：无法读取真实 vault 语料",
    };
  }
  const out: Partial<Record<MetricId, string>> = {};
  if (corpus.indexableDocs < 1000) {
    const reason = `未执行：真实 vault 仅 ${corpus.indexableDocs} 篇可索引文档，不足 1,000 篇`;
    out.firstIndex1000 = reason;
    out.fullAudit1000 = reason;
    out.residentMemory = reason;
  }
  if (corpus.indexableDocs < 450) {
    out.graph500Interaction = `未执行：真实 vault 仅 ${corpus.indexableDocs} 篇文档，不足以构成 500 节点图谱`;
  }
  return out;
}

export function buildReport(input: BuildReportInput): PerfE2EReport {
  const blockers = corpusBlockers(input.corpus);
  const metrics = METRIC_IDS.map((id) => {
    const raw = input.measurements[id];
    const measurement: MetricInput = raw ?? {
      id,
      profile: "cold",
      value: null,
      reason: blockers[id] ?? "未执行：本次运行未采集该指标",
    };
    if (measurement.value === null && blockers[id] !== undefined && !measurement.reason?.startsWith("未执行：")) {
      return judgeMetric({ ...measurement, reason: blockers[id] });
    }
    return judgeMetric(measurement);
  });

  const pass = metrics.filter((m) => m.status === "pass").length;
  const fail = metrics.filter((m) => m.status === "fail").length;
  const notRun = metrics.filter((m) => m.status === "not_run").length;
  const mode = notRun === 0 ? "measured" : pass + fail > 0 ? "partial" : "not_run";

  return {
    schema: REPORT_SCHEMA,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    mode,
    exe: input.exe,
    vault: input.vault,
    coldVault: input.coldVault ?? null,
    port: input.port,
    attach: input.attach,
    machine: input.machine,
    ...(input.binary !== undefined ? { binary: input.binary } : {}),
    corpus: input.corpus,
    metrics,
    summary: {
      measured: pass + fail,
      pass,
      fail,
      notRun,
      unmeasuredReasons: metrics
        .filter((m) => m.status === "not_run")
        .map((m) => `${m.id}: ${m.reason ?? "未执行"}`),
    },
    environmentNotes: input.environmentNotes ?? [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate a report JSON string. Throws on malformed or truncated data. */
export function parseReport(text: string): PerfE2EReport {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid report JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) throw new Error("invalid report: root must be an object");
  if (raw.schema !== REPORT_SCHEMA) {
    throw new Error(`invalid report schema: expected ${REPORT_SCHEMA}, got ${String(raw.schema)}`);
  }
  if (!isRecord(raw.machine) || typeof raw.machine.os !== "string" || typeof raw.machine.cpu !== "string") {
    throw new Error("invalid report: machine spec incomplete");
  }
  if (!Array.isArray(raw.metrics)) throw new Error("invalid report: metrics must be an array");
  const ids = new Set<string>();
  for (const item of raw.metrics) {
    if (!isRecord(item) || typeof item.id !== "string" || !METRIC_IDS.includes(item.id as MetricId)) {
      throw new Error("invalid report: unexpected metric entry");
    }
    if (
      item.status !== "pass" &&
      item.status !== "fail" &&
      item.status !== "not_run"
    ) {
      throw new Error(`invalid report: bad status for ${item.id}`);
    }
    if (item.status === "not_run" && typeof item.reason !== "string") {
      throw new Error(`invalid report: not_run metric ${item.id} has no reason`);
    }
    if ((item.status === "pass" || item.status === "fail") && !isFiniteNonNegative(item.value)) {
      throw new Error(`invalid report: measured metric ${item.id} has no numeric value`);
    }
    ids.add(item.id);
  }
  for (const id of METRIC_IDS) {
    if (!ids.has(id)) throw new Error(`invalid report: missing metric ${id}`);
  }
  if (!isRecord(raw.summary)) throw new Error("invalid report: summary missing");
  const expectedPass = raw.metrics.filter((m) => isRecord(m) && m.status === "pass").length;
  const expectedFail = raw.metrics.filter((m) => isRecord(m) && m.status === "fail").length;
  const expectedNotRun = raw.metrics.filter((m) => isRecord(m) && m.status === "not_run").length;
  if (
    raw.summary.pass !== expectedPass ||
    raw.summary.fail !== expectedFail ||
    raw.summary.notRun !== expectedNotRun ||
    raw.summary.measured !== expectedPass + expectedFail
  ) {
    throw new Error("invalid report: summary does not match metrics");
  }
  return raw as unknown as PerfE2EReport;
}

/** Exit code policy for the CLI: 0 all pass, 1 budget fail, 2 no measurements, 3 partial. */
export function exitCodeOf(report: PerfE2EReport): number {
  if (report.summary.fail > 0) return 1;
  if (report.summary.measured === 0) return 2;
  if (report.summary.notRun > 0) return 3;
  return 0;
}

export function formatSummary(report: PerfE2EReport): string {
  const lines = [
    `desktop E2E report (${report.schema}) — mode=${report.mode}`,
    `machine: ${report.machine.os} ${report.machine.arch} | ${report.machine.cpu} (${report.machine.cpuCores}c) | ${report.machine.totalMemoryMb} MB RAM`,
    `corpus: ${report.corpus === null ? "not scanned" : `${report.corpus.indexableDocs} indexable docs, mean ${report.corpus.meanBytes} bytes, max include depth ${report.corpus.maxIncludeDepth}`}`,
  ];
  for (const m of report.metrics) {
    const val =
      m.status === "not_run"
        ? "未执行"
        : `${m.value} ${m.unit}${m.secondaryValue !== null ? ` / ${m.secondaryValue} ms` : ""}`;
    lines.push(`  ${m.status.padEnd(7)} ${m.id.padEnd(20)} ${val} (limit ${m.limit} ${m.unit})`);
    if (m.reason !== null) lines.push(`          ${m.reason}`);
  }
  lines.push(
    `summary: pass=${report.summary.pass} fail=${report.summary.fail} not_run=${report.summary.notRun}`,
  );
  return lines.join("\n");
}
