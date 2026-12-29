/**
 * T-063 phase-3 — pure edge style / arrow-geometry tests for the GPU graph.
 */
import { describe, expect, it } from "vitest";
import {
  arrowHeadGeometry,
  edgeToneDash,
  edgeVisualWidth,
  isAggregatedKind,
} from "@features/graph/gpu/edgeStyle";

describe("edgeVisualWidth", () => {
  it("keeps plain doc edges at the base thickness", () => {
    const w = edgeVisualWidth({ thickness: 1, count: 1, kind: "doc" });
    expect(w).toBeCloseTo(1, 6);
  });

  it("scales aggregated edges with the folded reference count", () => {
    const one = edgeVisualWidth({ thickness: 1, count: 1, kind: "folder" });
    const many = edgeVisualWidth({ thickness: 1, count: 99, kind: "folder" });
    expect(many).toBeGreaterThan(one);
    expect(many).toBeLessThanOrEqual(3); // log10 count cap +2
  });

  it("widens a hot edge and clamps bad inputs", () => {
    const hot = edgeVisualWidth({ thickness: 2, count: 5, kind: "doc-folder", hot: true });
    const cold = edgeVisualWidth({ thickness: 2, count: 5, kind: "doc-folder", hot: false });
    expect(hot).toBeCloseTo(cold * 1.5, 6);
    const bad = edgeVisualWidth({ thickness: NaN, count: -3, kind: undefined });
    expect(bad).toBeCloseTo(1, 6);
  });

  it("classifies aggregated kinds", () => {
    expect(isAggregatedKind("folder")).toBe(true);
    expect(isAggregatedKind("doc-folder")).toBe(true);
    expect(isAggregatedKind("doc")).toBe(false);
    expect(isAggregatedKind(undefined)).toBe(false);
  });
});

describe("edgeToneDash", () => {
  it("maps three-state statuses to the shared stroke style", () => {
    expect(edgeToneDash("broken")).toEqual({ dash: "dashed", tone: "broken" });
    expect(edgeToneDash("unresolved")).toEqual({ dash: "dotted", tone: "unresolved" });
    expect(edgeToneDash("resolved")).toEqual({ dash: "solid", tone: "neutral" });
    expect(edgeToneDash("anchor-missing")).toEqual({ dash: "solid", tone: "neutral" });
  });
});

describe("arrowHeadGeometry", () => {
  it("returns null for a zero direction or a degenerate segment", () => {
    expect(arrowHeadGeometry({ ax: 0, ay: 0, bx: 10, by: 0, targetRadius: 2, size: 5, dir: 0 })).toBeNull();
    expect(arrowHeadGeometry({ ax: 0, ay: 0, bx: 0, by: 0, targetRadius: 2, size: 5, dir: 1 })).toBeNull();
  });

  it("places the tip outside the target disc along the segment", () => {
    const head = arrowHeadGeometry({ ax: 0, ay: 0, bx: 10, by: 0, targetRadius: 2, size: 5, dir: 1 });
    expect(head).not.toBeNull();
    // Tip clears the target (b) disc: 10 - radius 2 = 8; y on the segment axis.
    expect(head!.tip.x).toBeCloseTo(8, 6);
    expect(head!.tip.y).toBeCloseTo(0, 6);
    // Base is one size back from the tip and splayed perpendicular (vertical).
    expect(head!.baseLeft.x).toBeCloseTo(head!.baseRight.x, 6);
    expect(Math.abs(head!.baseLeft.y - head!.baseRight.y)).toBeGreaterThan(0);
  });

  it("flips the tip to the source end when dir is -1", () => {
    const head = arrowHeadGeometry({ ax: 0, ay: 0, bx: 10, by: 0, targetRadius: 2, size: 5, dir: -1 });
    expect(head).not.toBeNull();
    // Tip clears the source (a) disc: x = radius 2.
    expect(head!.tip.x).toBeCloseTo(2, 6);
  });
});
