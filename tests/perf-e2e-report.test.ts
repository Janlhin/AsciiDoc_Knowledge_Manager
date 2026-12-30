import { describe, expect, it } from "vitest";
import {
  METRIC_BUDGETS,
  METRIC_IDS,
  REPORT_SCHEMA,
  buildReport,
  budgetOf,
  corpusBlockers,
  exitCodeOf,
  formatSummary,
  judgeMetric,
  parseReport,
  type CorpusSpec,
  type MachineSpec,
  type MetricInput,
  type PerfE2EReport,
} from "../scripts/perf-e2e-core.ts";

const MACHINE: MachineSpec = {
  os: "win32 10.0.26100",
  arch: "x64",
  cpu: "Test CPU",
  cpuCores: 8,
  totalMemoryMb: 32768,
  node: "v26.15.1",
  webview2: "Edg/130.0.0.0",
  gpuRenderer: "Test GPU",
  screen: "1920x1080 @1x",
  powershell: "pwsh 7.4.0",
};

const CORPUS: CorpusSpec = {
  vaultPath: "D:/vaults/real-1000",
  indexableDocs: 1000,
  adocDocs: 1000,
  mdDocs: 0,
  totalBytes: 5_000_000,
  meanBytes: 5000,
  maxBytes: 42000,
  chineseChars: 120000,
  includeDocs: 80,
  maxIncludeDepth: 4,
  skippedLargeFiles: 0,
};

function allInputs(): Record<string, MetricInput> {
  return {
    coldStart: { id: "coldStart", profile: "cold", value: 1200 },
    firstIndex1000: { id: "firstIndex1000", profile: "cold", value: 9000 },
    incrementalIndex: { id: "incrementalIndex", profile: "hot", value: 80 },
    fullAudit1000: { id: "fullAudit1000", profile: "hot", value: 2000 },
    graph500Interaction: { id: "graph500Interaction", profile: "hot", value: 8.2, secondaryValue: 45 },
    residentMemory: { id: "residentMemory", profile: "hot", value: 320 },
  };
}

function makeReport(measurements: Partial<Record<string, MetricInput>> = allInputs()): PerfE2EReport {
  return buildReport({
    exe: "D:/app/adkm.exe",
    vault: CORPUS.vaultPath,
    coldVault: "D:/vaults/empty",
    port: 9446,
    attach: false,
    machine: MACHINE,
    corpus: CORPUS,
    measurements,
  });
}

describe("desktop E2E budgets", () => {
  it("defines all six targets with their exact limits and units", () => {
    expect(METRIC_IDS).toEqual([
      "coldStart",
      "firstIndex1000",
      "incrementalIndex",
      "fullAudit1000",
      "graph500Interaction",
      "residentMemory",
    ]);
    expect(METRIC_BUDGETS.map((b) => `${b.id}:${b.limit}${b.unit}`)).toEqual([
      "coldStart:3000ms",
      "firstIndex1000:30000ms",
      "incrementalIndex:200ms",
      "fullAudit1000:5000ms",
      "graph500Interaction:16.7ms",
      "residentMemory:500MB",
    ]);
    expect(budgetOf("graph500Interaction").secondaryLimit).toBe(200);
  });

  it("passes a value exactly on the boundary and fails just above it", () => {
    expect(judgeMetric({ id: "coldStart", profile: "cold", value: 3000 }).status).toBe("pass");
    expect(judgeMetric({ id: "coldStart", profile: "cold", value: 3000.01 }).status).toBe("fail");
    expect(judgeMetric({ id: "incrementalIndex", profile: "hot", value: 200 }).status).toBe("pass");
    expect(judgeMetric({ id: "incrementalIndex", profile: "hot", value: 201 }).status).toBe("fail");
    expect(judgeMetric({ id: "fullAudit1000", profile: "hot", value: 5000 }).status).toBe("pass");
    expect(judgeMetric({ id: "fullAudit1000", profile: "hot", value: 5001 }).status).toBe("fail");
    expect(judgeMetric({ id: "firstIndex1000", profile: "cold", value: 30000 }).status).toBe("pass");
    expect(judgeMetric({ id: "residentMemory", profile: "hot", value: 500 }).status).toBe("pass");
    expect(judgeMetric({ id: "residentMemory", profile: "hot", value: 500.1 }).status).toBe("fail");
  });

  it("judges both the frame p95 and the pick latency for graph interaction", () => {
    const ok = judgeMetric({
      id: "graph500Interaction",
      profile: "hot",
      value: 16.7,
      secondaryValue: 200,
    });
    expect(ok.status).toBe("pass");
    expect(ok.secondaryValue).toBe(200);

    const slowPick = judgeMetric({
      id: "graph500Interaction",
      profile: "hot",
      value: 10,
      secondaryValue: 201,
    });
    expect(slowPick.status).toBe("fail");
    expect(slowPick.reason).toContain("拾取延迟 201 ms");
  });

  it("never turns a missing, negative or non-finite value into a pass", () => {
    for (const value of [null, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const m = judgeMetric({ id: "coldStart", profile: "cold", value: value ?? null, reason: "未执行：原因" });
      expect(m.status).toBe("not_run");
      expect(m.value).toBeNull();
      expect(m.reason).toBe("未执行：原因");
    }
    const noReason = judgeMetric({ id: "coldStart", profile: "cold", value: null });
    expect(noReason.reason).toContain("未执行");
  });
});

describe("corpus-derived blockers", () => {
  it("blocks 1,000-doc and memory metrics when the real corpus is too small", () => {
    const small = { ...CORPUS, indexableDocs: 999 };
    const blockers = corpusBlockers(small);
    expect(blockers.firstIndex1000).toContain("999");
    expect(blockers.fullAudit1000).toContain("999");
    expect(blockers.residentMemory).toContain("999");
    expect(blockers.incrementalIndex).toBeUndefined();
    expect(blockers.graph500Interaction).toBeUndefined();
    expect(blockers.coldStart).toBeUndefined();
  });

  it("blocks the 500-node interaction metric below 450 documents", () => {
    const blockers = corpusBlockers({ ...CORPUS, indexableDocs: 449 });
    expect(blockers.graph500Interaction).toContain("449");
    expect(corpusBlockers(null).firstIndex1000).toContain("无法读取真实 vault");
  });
});

describe("report assembly and parsing", () => {
  it("builds a fully measured report when all six probes pass", () => {
    const report = makeReport();
    expect(report.schema).toBe(REPORT_SCHEMA);
    expect(report.mode).toBe("measured");
    expect(report.summary).toEqual({ measured: 6, pass: 6, fail: 0, notRun: 0, unmeasuredReasons: [] });
    expect(exitCodeOf(report)).toBe(0);
    expect(formatSummary(report)).toContain("pass=6 fail=0 not_run=0");
  });

  it("fills missing metrics with not_run and keeps explicit reasons", () => {
    const report = makeReport({
      ...allInputs(),
      coldStart: { id: "coldStart", profile: "cold", value: null, reason: "未执行：未提供空工作区" },
      incrementalIndex: { id: "incrementalIndex", profile: "hot", value: null, reason: "未执行：未授权写入" },
    });
    expect(report.mode).toBe("partial");
    expect(report.summary).toMatchObject({ measured: 4, pass: 4, fail: 0, notRun: 2 });
    expect(report.summary.unmeasuredReasons).toEqual([
      "coldStart: 未执行：未提供空工作区",
      "incrementalIndex: 未执行：未授权写入",
    ]);
    expect(exitCodeOf(report)).toBe(3);
  });

  it("marks an all-unmeasured report as not_run with exit code 2", () => {
    const report = makeReport({});
    expect(report.mode).toBe("not_run");
    expect(report.summary.notRun).toBe(6);
    expect(report.summary.unmeasuredReasons).toHaveLength(6);
    expect(exitCodeOf(report)).toBe(2);
    expect(parseReport(JSON.stringify(report))).toEqual(report);
  });

  it("returns exit code 1 when any real measurement exceeds its budget", () => {
    const report = makeReport({
      ...allInputs(),
      fullAudit1000: { id: "fullAudit1000", profile: "hot", value: 6000 },
    });
    expect(report.summary).toMatchObject({ measured: 6, pass: 5, fail: 1, notRun: 0 });
    expect(exitCodeOf(report)).toBe(1);
    expect(report.metrics.find((m) => m.id === "fullAudit1000")?.reason).toContain("6000 ms > 阈值 5000 ms");
  });

  it("rejects malformed, wrong-schema, incomplete or inconsistent reports", () => {
    expect(() => parseReport("{")).toThrow("invalid report JSON");
    expect(() => parseReport("[]")).toThrow("root must be an object");
    const base = makeReport();
    expect(() => parseReport(JSON.stringify({ ...base, schema: "other/1" }))).toThrow("invalid report schema");
    expect(() => parseReport(JSON.stringify({ ...base, metrics: base.metrics.slice(0, 5) }))).toThrow("missing metric");
    expect(() => parseReport(JSON.stringify({ ...base, summary: { ...base.summary, pass: 99 } }))).toThrow(
      "summary does not match metrics",
    );
    const withoutReason = structuredClone(base);
    withoutReason.metrics[0].status = "not_run";
    withoutReason.metrics[0].reason = null;
    expect(() => parseReport(JSON.stringify(withoutReason))).toThrow("has no reason");
  });
});
