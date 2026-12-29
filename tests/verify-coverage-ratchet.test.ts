/**
 * Regression tests for the coverage threshold ratchet (#208).
 * Pure-function checks only: no app boot, no DOM, no fixture files on disk.
 */
import { describe, expect, it } from "vitest";
import {
  checkRatchet,
  parseThresholds,
  type CoverageFloor,
} from "../scripts/verify-coverage-ratchet.ts";

describe("coverage threshold ratchet (#208)", () => {
  const history: readonly CoverageFloor[] = [
    { date: "2026-12-01", lines: 35, statements: 33, functions: 27, branches: 27 },
    { date: "2026-12-29", lines: 40, statements: 38, functions: 30, branches: 30 },
  ];

  it("parses the four numeric thresholds from vite.config.ts", () => {
    expect(
      parseThresholds(
        "coverage: { thresholds: { lines: 35, statements: 33,\n functions: 27, branches: 27 } }",
      ),
    ).toEqual({ lines: 35, statements: 33, functions: 27, branches: 27 });
    expect(parseThresholds("coverage: {}")).toBeNull();
  });

  it("fails when any threshold drops below the historical floor", () => {
    expect(checkRatchet({ lines: 35, statements: 33, functions: 27, branches: 27 }, history))
      .toHaveLength(4);
    expect(checkRatchet({ lines: 40, statements: 38, functions: 29, branches: 30 }, history))
      .toEqual(["vite.config.ts functions threshold 29 < floor 30"]);
  });

  it("allows raising thresholds and rejects lowering a recorded floor", () => {
    expect(checkRatchet({ lines: 45, statements: 42, functions: 35, branches: 33 }, history))
      .toEqual([]);
    const tampered: readonly CoverageFloor[] = [
      ...history,
      { date: "2026-12-30", lines: 30, statements: 38, functions: 30, branches: 30 },
    ];
    expect(checkRatchet({ lines: 40, statements: 38, functions: 30, branches: 30 }, tampered))
      .toEqual(["ratchet history lowered lines (40 -> 30) on 2026-12-30"]);
  });
});
