import { describe, expect, it } from "vitest";
import { layoutBenchExitCode, roundsWorkersMatch } from "../scripts/bench-stats.mjs";

const measuredEntry = {
  config: { nodes: 100000, requested: { workerCount: 1, sab: "off" } },
  render: { samples: { medianMs: 12 } },
  layout: { workersMatch: true },
  runError: null,
  sweepError: null,
};

describe("layout-bench honest summary", () => {
  it("only reports workersMatch=true when every round observed a match", () => {
    expect(roundsWorkersMatch([{ workersMatch: true }, { workersMatch: true }])).toBe(true);
    expect(roundsWorkersMatch([{ workersMatch: true }, { workersMatch: false }])).toBe(false);
    expect(roundsWorkersMatch([])).toBe(false);
  });

  it("does not treat missing layout stats (null) as a worker match", () => {
    expect(roundsWorkersMatch([{ workersMatch: null }])).toBe(false);
    expect(roundsWorkersMatch([{ workersMatch: true }, { workersMatch: null }])).toBe(false);
    expect(roundsWorkersMatch([{}])).toBe(false);
  });

  it("returns exit code 0 only when no cell error was swallowed", () => {
    expect(layoutBenchExitCode({ errors: [], entries: [measuredEntry] })).toBe(0);
    expect(layoutBenchExitCode({ errors: [{ message: "cell crashed" }], entries: [] })).toBe(1);
  });

  it("fails when runError, sweepError or a missing render hides a sampling failure", () => {
    expect(
      layoutBenchExitCode({ errors: [], entries: [{ ...measuredEntry, runError: "run(600) timed out" }] }),
    ).toBe(1);
    expect(
      layoutBenchExitCode({ errors: [], entries: [{ ...measuredEntry, sweepError: "sweep timed out" }] }),
    ).toBe(1);
    expect(
      layoutBenchExitCode({ errors: [], entries: [{ ...measuredEntry, render: null }] }),
    ).toBe(1);
  });

  it("reproduces the all-cells-failed case: no outer errors, null workersMatch, non-zero exit", () => {
    const entries = [
      {
        ...measuredEntry,
        config: { nodes: 100000, requested: { workerCount: 1, sab: "off" } },
        render: null,
        layout: { workersMatch: null },
        runError: "run(600) timed out",
      },
      {
        ...measuredEntry,
        config: { nodes: 200000, requested: { workerCount: 1, sab: "off" } },
        render: null,
        layout: { workersMatch: null },
        sweepError: "sweep failed",
      },
    ];
    const rounds = entries.map((e) => ({
      workersMatch: e.layout.workersMatch,
      runError: e.runError,
      sweepError: e.sweepError,
    }));
    expect(roundsWorkersMatch(rounds)).toBe(false);
    expect(layoutBenchExitCode({ errors: [], entries })).toBe(1);
  });
});
