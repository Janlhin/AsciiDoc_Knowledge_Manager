/**
 * Issue #652 — unified perfMark + exportable runtime diagnostics.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  clearPerfDiagnostics,
  exportPerfDiagnostics,
  perfMark,
} from "../src/core/perfMark";

describe("unified perfMark diagnostics (#652)", () => {
  afterEach(() => clearPerfDiagnostics());

  it("keeps the legacy window.__geodePerf number shape", () => {
    perfMark("metadataIndexMs", 12.345);
    const g = globalThis as { __geodePerf?: Record<string, number> };
    expect(g.__geodePerf?.metadataIndexMs).toBe(12.35);
  });

  it("records bounded samples, P95 and budget flags", () => {
    for (let i = 0; i < 50; i++) perfMark("metadataIndexMs", 10 + (i % 5));
    const diag = exportPerfDiagnostics().metadataIndexMs;
    expect(diag.samples.length).toBe(32);
    expect(diag.lastMs).toBe(14);
    expect(diag.budgetMs).toBe(200);
    expect(diag.overBudget).toBe(false);

    perfMark("searchScanMs", 250);
    const scan = exportPerfDiagnostics().searchScanMs;
    expect(scan.overBudget).toBe(true);
    expect(scan.p95Ms).toBe(250);
  });

  it("returns an independent snapshot and clears cleanly", () => {
    perfMark("graphBuildMs", 42);
    const snap = exportPerfDiagnostics();
    snap.graphBuildMs.samples.push(999);
    expect(exportPerfDiagnostics().graphBuildMs.samples).toEqual([42]);
    clearPerfDiagnostics();
    expect(exportPerfDiagnostics()).toEqual({});
  });
});
