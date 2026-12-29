/**
 * #68/#145/#256 regression: a 600+ node / two-component graph must settle to a
 * sane bbox and, once fitted, fill the viewport instead of shrinking into a
 * tiny off-centre cluster. Covers both the single-thread kernel and the 4-worker
 * SAB pool path (the latter is what the HUD in the bug report shows).
 */
import { describe, expect, it, vi } from "vitest";
import { fitBounds, worldToScreen } from "@features/graph/gpu/camera";
import { createLayout } from "@features/graph/gpu/layout";
import { LAYOUT_DEFAULTS } from "@features/graph/gpu/types";
import type { GpuEdge, GpuGraph, GpuNode, WorldBounds } from "@features/graph/gpu/types";
import { buildShardPlan, shardSummaries } from "@features/graph/gpu/layout/shard";
import type { PoolInMessage, PoolOutMessage } from "@features/graph/gpu/layout/protocol";

const VIEWPORT = { width: 1615, height: 945 };
const FIT_PADDING = 40;

/** Seeded 645-node / 204-edge graph with two weakly connected components. */
function makeTwoComponentGraph(n = 645, m = 204): GpuGraph {
  let s = 12345;
  const rng = (): number => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    return (s >>> 0) / 4294967296;
  };
  const nodes: GpuNode[] = [];
  const degree = new Array<number>(n).fill(0);
  const edges: GpuEdge[] = [];
  const split = Math.floor(n * 0.62);
  for (let e = 0; e < m; e++) {
    const component = e % 2 === 0 ? 0 : split;
    const span = e % 2 === 0 ? split : n - split;
    const a = component + Math.floor(rng() * span);
    let b = component + Math.floor(rng() * span);
    if (b === a) b = component + ((b - component + 1) % span);
    edges.push({ source: a, target: b, broken: e % 17 === 0 });
    degree[a] += 1;
    degree[b] += 1;
  }
  for (let i = 0; i < n; i++) {
    nodes.push({ id: `n${i}`, label: `n${i}`, resolved: true, degree: degree[i] });
  }
  return { nodes, edges };
}

function boundsOf(x: Float32Array, y: Float32Array): WorldBounds {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < x.length; i++) {
    if (x[i] < minX) minX = x[i];
    if (x[i] > maxX) maxX = x[i];
    if (y[i] < minY) minY = y[i];
    if (y[i] > maxY) maxY = y[i];
  }
  return { minX, minY, maxX, maxY };
}

function assertFillsViewport(x: Float32Array, y: Float32Array, bounds: WorldBounds): void {
  const bw = bounds.maxX - bounds.minX;
  const bh = bounds.maxY - bounds.minY;
  // A collapsed bbox would force k = MAX_K and hide the cluster in whitespace.
  expect(bw).toBeGreaterThan(100);
  expect(bh).toBeGreaterThan(100);
  expect(bw).toBeLessThan(1000);
  expect(bh).toBeLessThan(1000);

  const cam = fitBounds(bounds, VIEWPORT, FIT_PADDING);
  // The fit must not be clamped by MIN_K / MAX_K: it is derived from real bounds.
  expect(cam.k).toBeGreaterThan(0.15);
  expect(cam.k).toBeLessThan(6);
  const spanW = bw * cam.k;
  const spanH = bh * cam.k;
  const availW = VIEWPORT.width - FIT_PADDING * 2;
  const availH = VIEWPORT.height - FIT_PADDING * 2;
  expect(Math.max(spanW / availW, spanH / availH)).toBeCloseTo(1, 5);
  expect(spanW).toBeLessThanOrEqual(availW + 1);
  expect(spanH).toBeLessThanOrEqual(availH + 1);

  // Every node lands inside the viewport with padding after the fit.
  for (let i = 0; i < x.length; i++) {
    const pt = worldToScreen(cam, VIEWPORT, x[i], y[i]);
    expect(pt.x).toBeGreaterThanOrEqual(FIT_PADDING - 1);
    expect(pt.x).toBeLessThanOrEqual(VIEWPORT.width - FIT_PADDING + 1);
    expect(pt.y).toBeGreaterThanOrEqual(FIT_PADDING - 1);
    expect(pt.y).toBeLessThanOrEqual(VIEWPORT.height - FIT_PADDING + 1);
  }
}

/** Run the real pool-worker force math with one isolated module instance per worker. */
async function settlePoolWorkers(graph: GpuGraph, workerCount = 4) {
  const opts = { ...LAYOUT_DEFAULTS };
  const n = graph.nodes.length;
  let s = opts.seed >>> 0;
  const rng = (): number => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    return (s >>> 0) / 4294967296;
  };
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  const spread = opts.linkDistance * Math.sqrt(n) * 0.5;
  for (let i = 0; i < n; i++) {
    const angle = rng() * Math.PI * 2;
    const radius = spread * Math.sqrt(rng());
    x[i] = Math.cos(angle) * radius;
    y[i] = Math.sin(angle) * radius;
  }
  const vx = new Float32Array(n);
  const vy = new Float32Array(n);
  const ax = new Float32Array(n);
  const ay = new Float32Array(n);
  const mass = new Float32Array(n);
  for (let i = 0; i < n; i++) mass[i] = graph.nodes[i].degree + 1;
  const es = new Int32Array(graph.edges.map((e) => e.source));
  const et = new Int32Array(graph.edges.map((e) => e.target));
  const sabX = new SharedArrayBuffer(n * 4);
  const sabY = new SharedArrayBuffer(n * 4);
  new Float32Array(sabX).set(x);
  new Float32Array(sabY).set(y);
  const px = new Float32Array(sabX);
  const py = new Float32Array(sabY);
  const plan = buildShardPlan(graph, workerCount, { x: px, y: py });

  const workers: Array<{
    onmessage: (e: MessageEvent<PoolInMessage>) => void;
    out: PoolOutMessage[];
  }> = [];
  for (let wid = 0; wid < workerCount; wid++) {
    vi.resetModules();
    const out: PoolOutMessage[] = [];
    const g = globalThis as unknown as { self?: unknown };
    g.self = { postMessage: (msg: PoolOutMessage) => out.push(msg), onmessage: null };
    await import("@features/graph/gpu/layout/pool-worker");
    const onmessage = (g.self as { onmessage: (e: MessageEvent<PoolInMessage>) => void }).onmessage;
    workers.push({ onmessage, out });
    onmessage({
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
        opts: {},
        hops: 1,
        x: px,
        y: py,
        sab: true,
        sabX,
        sabY,
      },
    } as MessageEvent<PoolInMessage>);
  }

  let alpha = 1;
  for (let tick = 1; tick <= 300; tick++) {
    ax.fill(0);
    ay.fill(0);
    const sum = shardSummaries(plan, px, py, mass);
    const summaries = { comX: sum.comX, comY: sum.comY, mass: sum.mass };
    for (let wid = 0; wid < workerCount; wid++) {
      workers[wid].out.length = 0;
      workers[wid].onmessage({
        data: { type: "step", workerId: wid, epoch: tick, summaries },
      } as MessageEvent<PoolInMessage>);
      const msg = workers[wid].out.find((m) => m.type === "tick");
      if (!msg || msg.type !== "tick") throw new Error("pool worker did not reply");
      const start = plan.shardStart[wid];
      const end = plan.shardStart[wid + 1];
      for (let k = start; k < end; k++) {
        const node = plan.shardNodes[k];
        const slot = k - start;
        ax[node] += msg.fx[slot];
        ay[node] += msg.fy[slot];
      }
      for (let r = 0; r < msg.remoteIndex.length; r++) {
        ax[msg.remoteIndex[r]] += msg.remoteFx[r];
        ay[msg.remoteIndex[r]] += msg.remoteFy[r];
      }
    }
    alpha = Math.max(alpha * (1 - opts.alphaDecay), 1e-3);
    for (let i = 0; i < n; i++) {
      let fx = ax[i] - opts.gravity * px[i];
      let fy = ay[i] - opts.gravity * py[i];
      if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
        fx = 0;
        fy = 0;
      }
      let nvx = vx[i] * 0.9 + fx * alpha;
      let nvy = vy[i] * 0.9 + fy * alpha;
      const speed = Math.hypot(nvx, nvy);
      if (speed > opts.linkDistance) {
        nvx *= opts.linkDistance / speed;
        nvy *= opts.linkDistance / speed;
      }
      vx[i] = nvx;
      vy[i] = nvy;
      px[i] += nvx;
      py[i] += nvy;
    }
  }
  return { x: px, y: py, bounds: boundsOf(px, py) };
}

describe("gpu graph fit — 645-node two-component viewport coverage", () => {
  it("fits the settled single-thread layout into the viewport", () => {
    const graph = makeTwoComponentGraph();
    const layout = createLayout(graph);
    layout.stepUntil(layout.options.maxTicks);
    expect(layout.settled()).toBe(true);
    const bounds = layout.bounds();
    // bounds() must reflect the final positions, not the previous tick's cache.
    expect(bounds).toEqual(boundsOf(layout.x, layout.y));
    assertFillsViewport(layout.x, layout.y, bounds);
  });

  it("fits the settled 4-worker SAB pool layout into the viewport", async () => {
    const graph = makeTwoComponentGraph();
    const { x, y, bounds } = await settlePoolWorkers(graph, 4);
    assertFillsViewport(x, y, bounds);
  });

  it("does not clamp auto-fit on compact real-vault bboxes (#272)", () => {
    // A real 640-node / 110-link vault settles into a ~41-unit world bbox;
    // the old MAX_K = 6 left a ~246px cluster in a 1080x540 viewport.
    const b = { minX: -20.6, minY: -19.8, maxX: 20.6, maxY: 20.7 };
    const cam = fitBounds(b, VIEWPORT, 40);
    expect(cam.k).toBeGreaterThan(6);
    expect(cam.k).toBeCloseTo((VIEWPORT.height - 80) / (b.maxY - b.minY), 5);
    const left = worldToScreen(cam, VIEWPORT, b.minX, b.minY);
    const right = worldToScreen(cam, VIEWPORT, b.maxX, b.maxY);
    // The limiting dimension fills the padded viewport height (~100%).
    expect(right.y - left.y).toBeCloseTo(VIEWPORT.height - 80, 5);
    expect(left.x).toBeGreaterThanOrEqual(40 - 1e-6);
    expect(right.x).toBeLessThanOrEqual(VIEWPORT.width - 40 + 1e-6);
  });
});
