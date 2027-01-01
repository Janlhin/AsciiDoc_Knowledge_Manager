/**
 * Judgement logic for the scripted frame-budget gate, plus drift detection so
 * the documented budgets and existing regression red lines cannot silently
 * diverge from the script.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkPolicyDrift,
  evaluateBenchEntry,
  evaluateBenchInput,
  percentile,
  summarizeFrameSamples,
  type BenchEntry,
} from "../scripts/verify-frame-budget";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

describe("percentile", () => {
  it("uses nearest-rank over finite samples", () => {
    expect(percentile([], 0.95)).toBe(0);
    expect(percentile([8, 2, 6, 4], 0.5)).toBe(4);
    expect(percentile([10, 1, 2, 3, 4, 5, 6, 7, 8, 9], 0.95)).toBe(10);
    expect(percentile([1, Number.NaN, 9], 0.95)).toBe(9);
  });
});

describe("frame budget judgement", () => {
  it("passes at or below the 12 ms target", () => {
    const verdict = evaluateBenchEntry({ p95Ms: 11.8, mainThreadMs: 6 });
    expect(verdict.status).toBe("pass");
    expect(verdict.reasons).toEqual([]);
  });

  it("warns between target and hard line", () => {
    expect(evaluateBenchEntry({ p95Ms: 14.2 }).status).toBe("warn");
    expect(evaluateBenchEntry({ p95Ms: 16.7 }).status).toBe("warn");
  });

  it("accepts 16.7–20 ms only for 200k with a recorded degradation strategy", () => {
    const accepted = evaluateBenchEntry({ nodes: 200_000, p95Ms: 18.74 });
    expect(accepted.status).toBe("warn");
    expect(accepted.reasons.join(" ")).toContain("accepted budget");
    expect(evaluateBenchEntry({ nodes: 100_000, p95Ms: 18.74 }).status).toBe("fail");
    expect(evaluateBenchEntry({ nodes: 200_000, p95Ms: 20.1 }).status).toBe("fail");
  });

  it("fails on main-thread overrun or missing lowest-tier degradation", () => {
    expect(evaluateBenchEntry({ p95Ms: 10, mainThreadMs: 8.1 }).status).toBe("fail");
    expect(
      evaluateBenchEntry({ p95Ms: 10, tier: "C", effectsDegraded: false }).status,
    ).toBe("fail");
    expect(
      evaluateBenchEntry({ p95Ms: 10, tier: "C", effectsDegraded: true }).status,
    ).toBe("pass");
  });

  it("derives p95 from raw frame samples", () => {
    const samples = Array.from({ length: 20 }, (_, i) => (i >= 18 ? 25 : 10));
    expect(evaluateBenchEntry({ samples }).status).toBe("fail");
    expect(evaluateBenchEntry({ samples: Array(100).fill(11) }).status).toBe("pass");
  });

  it("enforces parse, search and preview ceilings", () => {
    const cases: [BenchEntry, "pass" | "warn" | "fail"][] = [
      [{ kind: "parse", ms: 200 }, "pass"],
      [{ kind: "parse", ms: 201 }, "fail"],
      [{ kind: "searchScan", ms: 100 }, "pass"],
      [{ kind: "searchScan", ms: 120 }, "fail"],
      [{ kind: "searchEndToEnd", ms: 400 }, "pass"],
      [{ kind: "searchEndToEnd", ms: 401 }, "fail"],
      [{ kind: "previewFirst", ms: 200 }, "pass"],
      [{ kind: "previewCached", ms: 101 }, "fail"],
    ];
    for (const [entry, expected] of cases) {
      expect(evaluateBenchEntry(entry).status).toBe(expected);
    }
  });

  it("aggregates multiple entries with fail dominating warn", () => {
    const verdict = evaluateBenchInput([
      { name: "100k", p95Ms: 14 },
      { name: "200k", nodes: 200_000, p95Ms: 18.74 },
    ]);
    expect(verdict.status).toBe("warn");
    expect(verdict.reasons).toHaveLength(2);
    expect(verdict.reasons[0]).toContain("100k:");

    const failed = evaluateBenchInput([
      { name: "100k", p95Ms: 14 },
      { name: "ui", p95Ms: 12, mainThreadMs: 10 },
    ]);
    expect(failed.status).toBe("fail");
    expect(() => evaluateBenchInput([])).toThrow(/no entries/);
  });
});

describe("policy drift detection", () => {
  const policy = read("../docs/perf-gate-policy.adoc");
  const workflow = read("../.github/workflows/perf.yml");
  const baseline = read("../docs/evidence/perf-kernel-baseline.json");

  it("accepts the repository's current policy and regression red lines", () => {
    expect(checkPolicyDrift(policy, workflow, baseline)).toEqual([]);
  });

  it("detects lowered budgets or removed regression red lines", () => {
    expect(checkPolicyDrift("p95 <= 12 ms only")).toContain("policy missing hard line 16.7 ms");
    expect(checkPolicyDrift(policy, "relative > 10%", baseline)).toContain(
      "perf.yml regression red line > 25% was removed",
    );
    expect(checkPolicyDrift(policy, workflow, '{"thresholdPct": 30}')).toContain(
      "local baseline thresholdPct 40 was lowered",
    );
  });
});

describe("frame tail metrics (#649)", () => {
  it("reports average FPS, 1% Low FPS, P95/P99 and jitter", () => {
    // 99 frames at 8 ms + 1 frame at 20 ms → 1% Low = 50 fps
    const samples = [...Array(99).fill(8), 20];
    const m = summarizeFrameSamples(samples);
    expect(m.sampleCount).toBe(100);
    expect(m.p95Ms).toBe(8);
    expect(m.p99Ms).toBe(8); // nearest-rank convention preserved
    expect(m.onePercentLowFps).toBeCloseTo(50, 2); // slowest 1% frame = 20 ms
    expect(m.avgFps).toBeGreaterThan(110);
    expect(m.jitterMs).toBeGreaterThan(0);
    expect(m.budget60).toBe("fail"); // p99 > 16.67 long tail
    expect(m.budget120).toBe("warn");
    expect(m.longTailFail).toBe(true);
  });

  it("passes both 60 and 120 FPS budgets on stable 8 ms frames", () => {
    const m = summarizeFrameSamples(Array(100).fill(8));
    expect(m.budget60).toBe("pass");
    expect(m.budget120).toBe("pass");
    expect(m.onePercentLowFps).toBeCloseTo(125, 2);
    expect(m.jitterMs).toBeCloseTo(0, 5);
    expect(evaluateBenchEntry({ samples: Array(100).fill(8), refreshHz: 120 }).status).toBe("pass");
  });

  it("fails long-tail overruns and warns on 120 Hz displays above 8.33 ms", () => {
    const tail = evaluateBenchEntry({ samples: [...Array(99).fill(8), 20], refreshHz: 120 });
    expect(tail.status).toBe("fail");
    expect(tail.reasons.join(" ")).toContain("long tail");
    const hz120 = evaluateBenchEntry({ samples: Array(100).fill(11), refreshHz: 120 });
    expect(hz120.status).toBe("warn");
    expect(hz120.reasons.join(" ")).toContain("120 FPS budget");
    expect(hz120.metrics?.budget60).toBe("pass");
  });
});
