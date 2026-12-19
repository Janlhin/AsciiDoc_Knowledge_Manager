// @vitest-environment node
/**
 * Edge viewport culling — pure-function cases.
 *
 * The contract under test: a segment is dropped only when no part of it can
 * reach the screen. Everything else (order, blocks, bounds refresh) exists to
 * make that drop cheap, so the cases below check the guarantee first and the
 * bookkeeping second.
 */
import { describe, expect, it } from "vitest";
import {
  buildBlockLayout,
  refreshEdgeBounds,
  visibleEdgeBlocks,
  visibleEdgeCount,
  visibleNodeCount,
  type BlockLayout,
  type EdgeBlock,
} from "../src/features/graph/gpu/culling.ts";
import { packNodeInstances } from "../src/features/graph/gpu/geometry.ts";
import type { CameraState, GpuGraph, GpuNode } from "../src/features/graph/gpu/types.ts";

/** Small deterministic LCG; keeps the fixtures reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function gridGraph(size: number, extraLongEdges: number): { graph: GpuGraph; x: Float32Array; y: Float32Array } {
  const next = rng(7);
  const nodes: GpuNode[] = [];
  const x = new Float32Array(size * size);
  const y = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const i = row * size + col;
      nodes.push({ id: `n${i}`, label: `n${i}`, resolved: true, degree: 0 });
      x[i] = col * 60 + next() * 5;
      y[i] = row * 60 + next() * 5;
    }
  }
  const edges: GpuGraph["edges"] = [];
  for (let i = 0; i + 1 < nodes.length; i++) {
    edges.push({ source: i, target: i + 1, broken: i % 7 === 0 });
    nodes[i].degree += 1;
    nodes[i + 1].degree += 1;
  }
  // A few spanning segments: their block must stay drawable even though the
  // midpoint cell may be off screen when either end is visible.
  for (let k = 0; k < extraLongEdges; k++) {
    const a = Math.floor(next() * nodes.length);
    const b = nodes.length - 1 - Math.floor(next() * nodes.length);
    edges.push({ source: a, target: b, broken: false });
    nodes[a].degree += 1;
    nodes[b].degree += 1;
  }
  return { graph: { nodes, edges }, x, y };
}

/** Edge ordinals covered by a set of blocks, read through the block order. */
function ordinalsOf(
  layout: BlockLayout,
  blocks: readonly EdgeBlock[],
  order: Int32Array,
): Set<number> {
  const out = new Set<number>();
  for (const block of blocks) {
    for (let p = block.base; p < block.base + block.count; p++) {
      const ordinal = order[p];
      if (ordinal !== undefined) out.add(ordinal);
    }
  }
  return out;
}

function segmentHitsView(
  edge: { source: number; target: number },
  x: Float32Array,
  y: Float32Array,
  cam: CameraState,
  viewport: { width: number; height: number },
): boolean {
  const halfW = viewport.width / 2 / cam.k;
  const halfH = viewport.height / 2 / cam.k;
  const loX = cam.x - halfW;
  const hiX = cam.x + halfW;
  const loY = cam.y - halfH;
  const hiY = cam.y + halfH;
  const minX = Math.min(x[edge.source], x[edge.target]);
  const maxX = Math.max(x[edge.source], x[edge.target]);
  const minY = Math.min(y[edge.source], y[edge.target]);
  const maxY = Math.max(y[edge.source], y[edge.target]);
  return !(maxX < loX || minX > hiX || maxY < loY || minY > hiY);
}

describe("edge block layout", () => {
  const { graph, x, y } = gridGraph(12, 8);
  const layout = buildBlockLayout(x, y, graph, 1);

  it("puts every valid edge in exactly one block, per bucket", () => {
    const normal = ordinalsOf(layout, layout.edgeBlocks.normal, layout.edgeOrder.normal);
    const broken = ordinalsOf(layout, layout.edgeBlocks.broken, layout.edgeOrder.broken);

    const expectNormal: number[] = [];
    const expectBroken: number[] = [];
    graph.edges.forEach((e, i) => (e.broken ? expectBroken : expectNormal).push(i));

    expect([...normal].sort((a, b) => a - b)).toEqual(expectNormal);
    expect([...broken].sort((a, b) => a - b)).toEqual(expectBroken);
    expect(normal.size + broken.size).toBe(graph.edges.length);
  });

  it("keeps block ranges contiguous and monotonic so one draw per block is enough", () => {
    for (const [blocks, order] of [
      [layout.edgeBlocks.normal, layout.edgeOrder.normal],
      [layout.edgeBlocks.broken, layout.edgeOrder.broken],
    ] as const) {
      let cursor = 0;
      for (const block of blocks) {
        expect(block.base).toBe(cursor);
        expect(block.count).toBeGreaterThan(0);
        cursor += block.count;
      }
      expect(cursor).toBe(order.length);
    }
  });

  it("drops edges whose endpoints are outside the node array", () => {
    const bad: GpuGraph = {
      nodes: [
        { id: "a", label: "A", resolved: true, degree: 0 },
        { id: "b", label: "B", resolved: true, degree: 0 },
      ],
      edges: [
        { source: 0, target: 1, broken: false },
        { source: 0, target: 9, broken: false },
        { source: -1, target: 1, broken: true },
      ],
    };
    const laid = buildBlockLayout(new Float32Array([0, 10]), new Float32Array([0, 10]), bad, 1);
    expect(laid.edgeOrder.normal.length).toBe(1);
    expect(laid.edgeOrder.broken.length).toBe(0);
  });

  it("handles an empty graph without blocks or order", () => {
    const empty = buildBlockLayout(new Float32Array(0), new Float32Array(0), { nodes: [], edges: [] }, 1);
    expect(empty.blocks).toHaveLength(0);
    expect(empty.edgeBlocks.normal).toHaveLength(0);
    expect(empty.edgeOrder.normal.length).toBe(0);
  });
});

describe("edge visibility", () => {
  const { graph, x, y } = gridGraph(14, 12);
  const layout = buildBlockLayout(x, y, graph, 1);
  const viewport = { width: 800, height: 600 };

  it("never drops a segment that still touches the viewport", () => {
    const next = rng(99);
    for (let trial = 0; trial < 40; trial++) {
      const cam: CameraState = {
        x: next() * 900 - 100,
        y: next() * 900 - 100,
        k: 0.4 + next() * 3,
      };
      const visibleNormal = visibleEdgeBlocks(layout.edgeBlocks.normal, cam, viewport);
      const visibleBroken = visibleEdgeBlocks(layout.edgeBlocks.broken, cam, viewport);
      const kept = new Set<number>([
        ...ordinalsOf(layout, visibleNormal, layout.edgeOrder.normal),
        ...ordinalsOf(layout, visibleBroken, layout.edgeOrder.broken),
      ]);

      graph.edges.forEach((edge, ordinal) => {
        if (!segmentHitsView(edge, x, y, cam, viewport)) return;
        expect(kept.has(ordinal)).toBe(true);
      });
    }
  });

  it("does drop the offscreen majority once the camera is zoomed in", () => {
    const cam: CameraState = { x: 60, y: 60, k: 4 };
    const visible =
      visibleEdgeCount(visibleEdgeBlocks(layout.edgeBlocks.normal, cam, viewport)) +
      visibleEdgeCount(visibleEdgeBlocks(layout.edgeBlocks.broken, cam, viewport));
    expect(visible).toBeGreaterThan(0);
    expect(visible).toBeLessThan(graph.edges.length);
  });

  it("returns nothing when the camera looks away from the whole graph", () => {
    const cam: CameraState = { x: 1e6, y: 1e6, k: 1 };
    expect(visibleEdgeBlocks(layout.edgeBlocks.normal, cam, viewport)).toHaveLength(0);
    expect(visibleEdgeBlocks(layout.edgeBlocks.broken, cam, viewport)).toHaveLength(0);
  });

  it("counts edges, not element indices", () => {
    expect(visibleEdgeCount(layout.edgeBlocks.normal)).toBe(layout.edgeOrder.normal.length);
    expect(visibleNodeCount(layout.blocks)).toBe(graph.nodes.length);
  });
});

describe("bounds refresh", () => {
  it("re-tightens boxes after the layout moves, so drift cannot cull a visible edge", () => {
    const graph: GpuGraph = {
      nodes: [
        { id: "a", label: "A", resolved: true, degree: 1 },
        { id: "b", label: "B", resolved: true, degree: 1 },
        { id: "c", label: "C", resolved: true, degree: 1 },
        { id: "d", label: "D", resolved: true, degree: 1 },
      ],
      edges: [
        { source: 0, target: 1, broken: false },
        { source: 2, target: 3, broken: false },
      ],
    };
    const x0 = new Float32Array([0, 10, 2000, 2010]);
    const y0 = new Float32Array(4);
    const layout = buildBlockLayout(x0, y0, graph, 1);
    expect(layout.edgeBlocks.normal).toHaveLength(2);

    // Everything collapses next to the origin: without a refresh the second
    // block would still sit at x≈2000 and be culled.
    const x1 = new Float32Array([0, 10, 20, 30]);
    const y1 = new Float32Array(4);
    const cam: CameraState = { x: 15, y: 0, k: 4 };
    const viewport = { width: 400, height: 300 };
    expect(visibleEdgeBlocks(layout.edgeBlocks.normal, cam, viewport)).toHaveLength(1);

    refreshEdgeBounds(layout, x1, y1);
    expect(visibleEdgeBlocks(layout.edgeBlocks.normal, cam, viewport)).toHaveLength(2);
  });
});

describe("index buffer reordering", () => {
  const { graph, x, y } = gridGraph(8, 4);
  const layout = buildBlockLayout(x, y, graph, 1);

  it("keeps the same segment multiset, only reordered", () => {
    const plain = packNodeInstances(graph, { perm: layout.perm });
    const ordered = packNodeInstances(graph, {
      perm: layout.perm,
      edgeOrder: layout.edgeOrder,
    });

    const key = (buf: Uint32Array) => {
      const pairs: string[] = [];
      for (let i = 0; i + 1 < buf.length; i += 2) {
        const a = buf[i];
        const b = buf[i + 1];
        pairs.push(a < b ? `${a}-${b}` : `${b}-${a}`);
      }
      return pairs.sort();
    };

    expect(ordered.normalEdges.length).toBe(plain.normalEdges.length);
    expect(key(ordered.normalEdges)).toEqual(key(plain.normalEdges));
    expect(key(ordered.brokenEdges)).toEqual(key(plain.brokenEdges));
  });

  it("maps edge ends into packed node order, not original order", () => {
    const ordered = packNodeInstances(graph, {
      perm: layout.perm,
      edgeOrder: layout.edgeOrder,
    });
    const first = graph.edges[layout.edgeOrder.normal[0]];
    expect(ordered.normalEdges[0]).toBe(layout.perm[first.source]);
    expect(ordered.normalEdges[1]).toBe(layout.perm[first.target]);
  });
});
