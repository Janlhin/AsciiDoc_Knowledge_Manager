// @vitest-environment jsdom
/**
 * T-063 phase-3 — pure instanced-edge geometry cases.
 *
 * No WebGL / DOM dependency: the instance layout, bucket split and static
 * descriptor baking are exercised directly against the typed arrays.
 */
import { describe, expect, it } from "vitest";
import {
  ARROW_VERT_ORDER,
  EDGE_INSTANCE_STRIDE,
  STRIP_QUAD_CORNERS,
  STRIP_QUAD_INDICES,
  aggregatedCount,
  buildEdgeInstances,
  fillEdgeInstanceCoords,
  fillEdgeInstanceStatic,
} from "../src/features/graph/gpu/edgeStrip.ts";
import type { GpuEdge, GpuNode } from "../src/features/graph/gpu/types.ts";

const nodes: GpuNode[] = [
  { id: "a", label: "A", resolved: true, degree: 3 },
  { id: "b", label: "B", resolved: true, degree: 1 },
  { id: "c", label: "C", resolved: false, degree: 0 },
];

describe("edgeStrip instance layout", () => {
  it("quad corners and topology match the node quad convention", () => {
    expect(STRIP_QUAD_CORNERS.length).toBe(8);
    expect(STRIP_QUAD_INDICES.length).toBe(6);
    expect(ARROW_VERT_ORDER).toEqual([0, 1, 2]);
  });

  it("splits normal / broken edges and drops out-of-range endpoints", () => {
    const edges: GpuEdge[] = [
      { source: 0, target: 1, broken: false },
      { source: 0, target: 2, broken: true },
      { source: 99, target: 1, broken: false },
    ];
    const { normal, broken } = buildEdgeInstances(edges, nodes, 1, 1);
    expect(normal).toHaveLength(1);
    expect(broken).toHaveLength(1);
    expect(normal[0].source).toBe(0);
    expect(normal[0].target).toBe(1);
  });

  it("computes a wider half-width for aggregated folder edges", () => {
    const edges: GpuEdge[] = [
      { source: 0, target: 1, broken: false, count: 1 },
      { source: 0, target: 1, broken: false, count: 21, edgeKind: "folder" },
    ];
    const { normal } = buildEdgeInstances(edges, nodes, 1, 1);
    expect(normal[1].halfWidthCss).toBeGreaterThan(normal[0].halfWidthCss);
    expect(aggregatedCount(edges)).toBe(1);
  });

  it("bakes static fields and refreshes endpoint coords from packed positions", () => {
    const edges: GpuEdge[] = [{ source: 0, target: 1, broken: false, arrowDir: 1 }];
    const { normal } = buildEdgeInstances(edges, nodes, 2, 1);
    const inst = new Float32Array(normal.length * EDGE_INSTANCE_STRIDE);
    fillEdgeInstanceStatic(inst, normal);

    const positions = new Float32Array([10, 20, 30, 40]);
    const pairs = new Uint32Array([0, 1]);
    fillEdgeInstanceCoords(inst, normal, pairs, positions);

    expect(inst[0]).toBe(10);
    expect(inst[1]).toBe(20);
    expect(inst[2]).toBe(30);
    expect(inst[3]).toBe(40);
    // static: half-width, arrow dir, target radius, hot flag
    expect(inst[5]).toBe(1);
    expect(inst[7]).toBe(0);
    expect(inst[4]).toBeGreaterThan(0);
  });
});
