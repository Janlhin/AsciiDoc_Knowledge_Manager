/**
 * Issue #369 — CPU/GPU physics consistency regressions.
 *
 * Covers the integration regressions left by merging #276/#277/#333/#353/#359:
 *  1. soft over-length edge constraint must be applied by BOTH GPU kernels;
 *  2. deterministic node-radius collision separation must run on main and pool
 *     paths for ANY graph size (not only n <= 64);
 *  3. main-thread and pool kernels must agree on the same force model.
 */
import { describe, expect, it, vi } from "vitest";
import { createLayout } from "@features/graph/gpu/layout";
import { springPair } from "@features/graph/gpu/layout/forces";
import { ALPHA_MIN, DAMPING_BASE, MAX_STEP_FACTOR, nodeCollisionRadius } from "@features/graph/gpu/layout/physics";
import { buildShardPlan } from "@features/graph/gpu/layout/shard";
import { LAYOUT_DEFAULTS, type GpuEdge, type GpuGraph, type GpuNode, type LayoutOptions } from "@features/graph/gpu/types";
import type { PoolInMessage, PoolOutMessage } from "@features/graph/gpu/layout/protocol";

function makeChain(n: number): GpuGraph {
  const nodes: GpuNode[] = Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    label: `n${i}`,
    resolved: true,
    degree: i === 0 || i === n - 1 ? 1 : 2,
  }));
  const edges: GpuEdge[] = Array.from({ length: n - 1 }, (_, i) => ({
    source: i,
    target: i + 1,
    broken: false,
  }));
  return { nodes, edges };
}

/** Nodes initially packed on a tight lattice so every disc overlaps its neighbours. */
function makeOverlappingGraph(n: number): GpuGraph {
  const nodes: GpuNode[] = Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    label: `n${i}`,
    resolved: true,
    degree: 0,
  }));
  return { nodes, edges: [] };
}

function overlapCount(x: Float32Array, y: Float32Array, radius: Float32Array): number {
  let overlaps = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = i + 1; j < x.length; j++) {
      const rSum = radius[i] + radius[j];
      if (Math.hypot(x[i] - x[j], y[i] - y[j]) < rSum - 0.01) overlaps++;
    }
  }
  return overlaps;
}

function radiusOf(graph: GpuGraph): Float32Array {
  return Float32Array.from(graph.nodes, (n) => nodeCollisionRadius(n.degree));
}

async function loadPoolWorker(): Promise<{
  onmessage: (e: MessageEvent<PoolInMessage>) => void;
  out: PoolOutMessage[];
}> {
  vi.resetModules();
  const out: PoolOutMessage[] = [];
  const g = globalThis as unknown as { self?: unknown };
  g.self = { postMessage: (msg: PoolOutMessage) => out.push(msg), onmessage: null };
  await import("@features/graph/gpu/layout/pool-worker");
  const onmessage = (g.self as { onmessage: (e: MessageEvent<PoolInMessage>) => void }).onmessage;
  return { onmessage, out };
}

/** Drive `workerCount` isolated pool-worker instances with the pool-client integration loop. */
async function runPoolKernel(
  graph: GpuGraph,
  x0: Float32Array,
  y0: Float32Array,
  opts: Partial<LayoutOptions>,
  workerCount: number,
  ticks: number,
): Promise<{ x: Float32Array; y: Float32Array }> {
  const options: LayoutOptions = { ...LAYOUT_DEFAULTS, ...opts };
  const n = graph.nodes.length;
  const x = x0.slice();
  const y = y0.slice();
  const vx = new Float32Array(n);
  const vy = new Float32Array(n);
  const mass = Float32Array.from(graph.nodes, (node) => node.degree + 1);
  const invMass = Float32Array.from(graph.nodes, (node) => 1 / Math.min(64, 1 + 0.5 * node.degree));
  const radius = radiusOf(graph);
  const es = new Int32Array(graph.edges.map((e) => e.source));
  const et = new Int32Array(graph.edges.map((e) => e.target));
  const plan = buildShardPlan(graph, workerCount, { x, y });

  const workers: Array<{
    onmessage: (e: MessageEvent<PoolInMessage>) => void;
    out: PoolOutMessage[];
  }> = [];
  for (let wid = 0; wid < workerCount; wid++) {
    const w = await loadPoolWorker();
    workers.push(w);
    w.onmessage({
      data: {
        type: "init",
        workerId: wid,
        shardCount: plan.shardCount,
        shardOf: plan.shardOf,
        shardStart: plan.shardStart,
        shardNodes: plan.shardNodes,
        edgeStart: plan.edgeStart,
        edgeByShard: plan.edgeByShard,
        es,
        et,
        mass,
        invMass,
        radius,
        opts: options,
        hops: 1,
        x,
        y,
        sab: false,
      },
    } as MessageEvent<PoolInMessage>);
  }

  let alpha = 1;
  const maxStep = options.linkDistance * MAX_STEP_FACTOR;
  for (let tick = 1; tick <= ticks; tick++) {
    const ax = new Float32Array(n);
    const ay = new Float32Array(n);
    for (let wid = 0; wid < workerCount; wid++) {
      const w = workers[wid];
      w.out.length = 0;
      w.onmessage({
        data: { type: "step", epoch: tick, snapshotX: x, snapshotY: y },
      } as MessageEvent<PoolInMessage>);
      const msg = w.out.find((m) => m.type === "tick");
      if (!msg || msg.type !== "tick") throw new Error(`worker ${wid} did not reply`);
      const start = plan.shardStart[wid];
      const end = plan.shardStart[wid + 1];
      for (let k = start; k < end; k++) {
        const node = plan.shardNodes[k];
        ax[node] += msg.fx[k - start];
        ay[node] += msg.fy[k - start];
      }
      for (let r = 0; r < msg.remoteIndex.length; r++) {
        ax[msg.remoteIndex[r]] += msg.remoteFx[r];
        ay[msg.remoteIndex[r]] += msg.remoteFy[r];
      }
    }
    alpha = Math.max(alpha * (1 - options.alphaDecay), ALPHA_MIN);
    for (let i = 0; i < n; i++) {
      let nvx = vx[i] * DAMPING_BASE + (ax[i] - options.gravity * x[i]) * alpha;
      let nvy = vy[i] * DAMPING_BASE + (ay[i] - options.gravity * y[i]) * alpha;
      const speed = Math.hypot(nvx, nvy);
      if (speed > maxStep) {
        nvx *= maxStep / speed;
        nvy *= maxStep / speed;
      }
      vx[i] = nvx;
      vy[i] = nvy;
      x[i] += nvx;
      y[i] += nvy;
    }
  }
  return { x, y };
}

describe("issue #369 — soft over-length edge constraint", () => {
  it("main-thread fallback applies the same capped spring force as springPair on a long edge", () => {
    const link = 40;
    const d = 294; // beyond 3*link soft limit; excess capped at 4*link
    const graph: GpuGraph = {
      nodes: [
        { id: "a", label: "a", resolved: true, degree: 1 },
        { id: "b", label: "b", resolved: true, degree: 1 },
      ],
      edges: [{ source: 0, target: 1, broken: true }],
    };
    const layout = createLayout(graph, { linkDistance: link, charge: 0, gravity: 0, alphaDecay: 0.03 });
    layout.x[0] = 0;
    layout.y[0] = 0;
    layout.x[1] = d;
    layout.y[1] = 0;
    layout.step();
    const alpha = 1 - 0.03;
    const expected = springPair(link, 0, 0, d, 0, 1).fx * alpha;
    const plainSpring = 0.1 * (d - link) * alpha;
    expect(layout.vx[0]).toBeGreaterThan(plainSpring + 1);
    expect(layout.vx[0]).toBeCloseTo(expected, 4);
    expect(layout.vx[1]).toBeCloseTo(-expected, 4);
  });

  it("pool worker applies the same capped spring force as springPair on a long edge", async () => {
    const link = 40;
    const d = 294;
    const graph: GpuGraph = {
      nodes: [
        { id: "a", label: "a", resolved: true, degree: 1 },
        { id: "b", label: "b", resolved: true, degree: 1 },
      ],
      edges: [{ source: 0, target: 1, broken: true }],
    };
    const x = new Float32Array([0, d]);
    const y = new Float32Array([0, 0]);
    const { x: nx } = await runPoolKernel(graph, x, y, { linkDistance: link, charge: 0, gravity: 0, alphaDecay: 0.03 }, 2, 1);
    // first tick displacement = vx * 1 (damping from zero velocity)
    const expected = springPair(link, 0, 0, d, 0, 1).fx * (1 - 0.03);
    expect(nx[0]).toBeCloseTo(expected, 2);
    expect(nx[1]).toBeCloseTo(d - expected, 2);
  });

  it("a long broken chain link never flings nodes into a spike", () => {
    const graph = makeChain(8);
    const layout = createLayout(graph, { linkDistance: 40, charge: 0, gravity: 0, alphaDecay: 0.01 });
    for (let i = 0; i < graph.nodes.length; i++) {
      layout.x[i] = i * 200; // 5x soft limit stretched over a single broken link
      layout.y[i] = 0;
    }
    layout.stepUntil(300);
    const b = layout.bounds();
    expect(Number.isFinite(b.minX + b.maxX + b.minY + b.maxY)).toBe(true);
    // original span 1400 must contract substantially, not stay a stretched spike
    expect(b.maxX - b.minX).toBeLessThan(800);
    for (let i = 0; i < layout.count; i++) {
      expect(Math.abs(layout.vx[i])).toBeLessThanOrEqual(layout.options.linkDistance + 1e-3);
    }
  });
});

describe("issue #369 — node collision separation at real graph scale", () => {
  const N = 640;
  const SPACING = 1;

  function packedPositions(): { x: Float32Array; y: Float32Array } {
    const x = new Float32Array(N);
    const y = new Float32Array(N);
    const cols = 32;
    for (let i = 0; i < N; i++) {
      x[i] = (i % cols) * SPACING;
      y[i] = Math.floor(i / cols) * SPACING;
    }
    return { x, y };
  }

  it("main-thread fallback separates 640 overlapping nodes (no n <= 64 cutoff)", () => {
    const graph = makeOverlappingGraph(N);
    const radius = radiusOf(graph);
    const layout = createLayout(graph, { linkDistance: 40, charge: 0, gravity: 0, alphaDecay: 0.005 });
    const start = packedPositions();
    layout.x.set(start.x);
    layout.y.set(start.y);
    expect(overlapCount(layout.x, layout.y, radius)).toBeGreaterThan(0);
    layout.stepUntil(300);
    expect(overlapCount(layout.x, layout.y, radius)).toBe(0);
  });

  it("pool worker separates 640 overlapping nodes across 4 shards", async () => {
    const graph = makeOverlappingGraph(N);
    const radius = radiusOf(graph);
    const start = packedPositions();
    const { x, y } = await runPoolKernel(graph, start.x, start.y, {
      linkDistance: 40,
      charge: 0,
      gravity: 0,
      alphaDecay: 0.005,
    }, 4, 300);
    expect(overlapCount(x, y, radius)).toBe(0);
  });

  it("main and pool kernels stay within 20% mean nearest-neighbour spacing on the 640-node overlap fixture", async () => {
    const graph = makeOverlappingGraph(N);
    const start = packedPositions();
    const opts = { linkDistance: 40, charge: 0, gravity: 0, alphaDecay: 0.005 };
    const layout = createLayout(graph, opts);
    layout.x.set(start.x);
    layout.y.set(start.y);
    layout.stepUntil(300);
    const pool = await runPoolKernel(graph, start.x, start.y, opts, 4, 300);

    const meanNN = (x: Float32Array, y: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < N; i++) {
        let best = Infinity;
        for (let j = 0; j < N; j++) {
          if (i === j) continue;
          const d = Math.hypot(x[i] - x[j], y[i] - y[j]);
          if (d < best) best = d;
        }
        sum += best;
      }
      return sum / N;
    };
    const a = meanNN(layout.x, layout.y);
    const b = meanNN(pool.x, pool.y);
    expect(a).toBeGreaterThan(10);
    expect(Math.abs(a - b) / a).toBeLessThan(0.2);
  });
});
