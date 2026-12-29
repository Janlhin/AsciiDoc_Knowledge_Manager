/**
 * Unit tests for the CPU→GPU force preference mapping (issue #354).
 * Pure module: maps GraphForces onto LayoutOptions without rebuilding the graph.
 */
import { describe, expect, it } from "vitest";
import { mapForcesToOptions } from "@features/graph/gpu/forceMapping";
import { DEFAULT_PREFS } from "@features/graph/graphPrefs";

describe("mapForcesToOptions", () => {
  it("maps the CPU default prefs onto the GPU kernel's tuned defaults", () => {
    const opts = mapForcesToOptions(DEFAULT_PREFS.forces);
    // repel 200 -> charge 100; center 0.06 -> gravity 0.0032;
    // linkForce 0.5 -> springStrength 1; circle 0.06 -> radial 0.006.
    expect(opts.charge).toBeCloseTo(100, 6);
    expect(opts.gravity).toBeCloseTo(0.0032, 6);
    expect(opts.linkDistance).toBe(70);
    expect(opts.springStrength).toBeCloseTo(1, 6);
    expect(opts.radial).toBeCloseTo(0.006, 6);
  });

  it("maps each force pref onto the corresponding layout option", () => {
    const opts = mapForcesToOptions({
      center: 0.2,
      circle: 0.2,
      repel: 400,
      linkForce: 1,
      linkDistance: 120,
    });
    expect(opts.charge).toBeCloseTo(200, 6);
    expect(opts.gravity).toBeCloseTo(0.2 * (0.0032 / 0.06), 6);
    expect(opts.linkDistance).toBe(120);
    expect(opts.springStrength).toBeCloseTo(2, 6);
    expect(opts.radial).toBeCloseTo(0.02, 6);
    expect(opts.radialRadius).toBeCloseTo(120 * 1.4, 6);
  });

  it("clamps out-of-range / non-finite values", () => {
    const opts = mapForcesToOptions({
      center: Number.NaN,
      circle: 99,
      repel: 5,
      linkForce: -3,
      linkDistance: 5,
    });
    expect(opts.charge).toBeGreaterThanOrEqual(4);
    expect(opts.gravity).toBeGreaterThanOrEqual(0);
    expect(opts.linkDistance).toBeGreaterThanOrEqual(20);
    expect(opts.springStrength).toBeGreaterThanOrEqual(0);
    expect(opts.radial).toBeGreaterThanOrEqual(0);
  });

  it("never leaves the force options undefined", () => {
    const opts = mapForcesToOptions(DEFAULT_PREFS.forces);
    for (const key of ["charge", "gravity", "linkDistance", "springStrength", "radial", "radialRadius"] as const) {
      expect(Number.isFinite(opts[key])).toBe(true);
    }
  });
});
