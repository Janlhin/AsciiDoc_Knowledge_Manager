/**
 * GPU graph layout kernel & multi-worker pool root-cause regression tests
 * (the real failure behind #68 / #145 / #272's rejected "41×41 camera" theory):
 *
 *  1. Pool workers built a near-field grid containing ONLY their own shard's
 *     nodes, so cross-shard near repulsion was exactly zero, and `repelFar`
 *     reduced every other shard to one giant point mass at its centroid (while
 *     ignoring own-shard far pairs and pairs outside 3×3 cells). This tore the
 *     graph into strip-shaped clumps and pushed centroids into ring/spike shapes.
 *  2. Even the single-thread kernel converged 600+ sparse nodes to a tiny
 *     ~9.6-unit mean-neighbour spacing (nodes stacked on top of each other) with
 *     `charge=24, linkDistance=40, gravity=0.01`.
 *  3. `LayoutImpl.bounds()` returned cached pre-integration bounds, not current
 *     positions.
 *  4. `NODE_VERTEX_SRC` ignored zoom on `a_radius` (`a_corner * a_radius` in screen
 *     space), contradicting its `world-space radius` contract and `PickIndex`.
 */
import { describe, expect, it, vi } from "vitest";
import { createLayout } from "@features/graph/gpu/layout";
import { LAYOUT_DEFAULTS, type GpuGraph } from "@features/graph/gpu/types";
import { fitBounds } from "@features/graph/gpu/camera";
import { nodeRadius } from "@features/graph/gpu/geometry";
import {
  EDGE_FRAGMENT_SRC,
  EDGE_VERTEX_SRC,
  NODE_FRAGMENT_SRC,
  NODE_VERTEX_SRC,
} from "@features/graph/gpu/shaders";
import { RepulsionKernel } from "@features/graph/gpu/layout/repulsion";
import { EPS2 } from "@features/graph/gpu/layout/forces";
import type { PoolInMessage, PoolOutMessage } from "@features/graph/gpu/layout/protocol";

function boundsOf(x: Float32Array, y: Float32Array) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < x.length; i++) {
    minX = Math.min(minX, x[i]); maxX = Math.max(maxX, x[i]);
    minY = Math.min(minY, y[i]); maxY = Math.max(maxY, y[i]);
  }
  return { minX, minY, maxX, maxY };
}

function qualityOf(g: GpuGraph, x: Float32Array, y: Float32Array) {
  const n = g.nodes.length;
  let nnSum = 0;
  let overlapNodes = 0;
  for (let i = 0; i < n; i++) {
    let best = Infinity;
    let overlaps = false;
    const ri = nodeRadius(g.nodes[i].degree, 1);
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const d = Math.hypot(x[i] - x[j], y[i] - y[j]);
      if (d < best) best = d;
      if (d < ri + nodeRadius(g.nodes[j].degree, 1)) overlaps = true;
    }
    nnSum += best;
    if (overlaps) overlapNodes++;
  }
  const b = boundsOf(x, y);
  return { meanNN: nnSum / Math.max(1, n), overlapRatio: overlapNodes / Math.max(1, n), bw: b.maxX - b.minX, bh: b.maxY - b.minY, b };
}

/** Sparse knowledge-vault shape: ~80% isolated notes, a few hubs and small local groups. */
function makeSparseVaultGraph(n = 640, edgeCount = 120, seed = 7): GpuGraph {
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= (s << 13) >>> 0; s ^= s >>> 17; s ^= (s << 5) >>> 0; s >>>= 0;
    return s / 4294967296;
  };
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `note/${i}.adoc`, label: `note ${i}`, resolved: true, degree: 0 }));
  const edges: GpuGraph["edges"] = [];
  const seen = new Set<string>();
  // Most links concentrate in a connected minority of ~130 active notes (like a real vault).
  const activeCount = Math.min(140, n);
  while (edges.length < edgeCount) {
    const a = Math.floor(rnd() * activeCount);
    const b = Math.floor(rnd() * activeCount);
    if (a === b) continue;
    const k = `${Math.min(a, b)}-${Math.max(a, b)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    edges.push({ source: a, target: b, broken: false });
    nodes[a].degree++; nodes[b].degree++;
  }
  return { nodes, edges };
}

/** Load isolated instances of the real pool-worker module and step them for `ticks`. */
async function runPoolWorkers(graph: GpuGraph, workerCount: number, ticks: number, shardOverride?: (i: number) => number) {
  const opts = LAYOUT_DEFAULTS;
  const n = graph.nodes.length;
  let s = opts.seed >>> 0;
  const next = () => {
    s ^= (s << 13) >>> 0; s ^= s >>> 17; s ^= (s << 5) >>> 0; s >>>= 0;
    return s / 4294967296;
  };
  const x = new Float32Array(n), y = new Float32Array(n), vx = new Float32Array(n), vy = new Float32Array(n);
  const spread = opts.linkDistance * Math.sqrt(Math.max(n, 1)) * 0.5;
  for (let i = 0; i < n; i++) {
    const angle = next() * Math.PI * 2, r = spread * Math.sqrt(next());
    x[i] = Math.cos(angle) * r; y[i] = Math.sin(angle) * r;
  }
  const { buildShardPlan } = await import("@features/graph/gpu/layout/shard");
  const plan = buildShardPlan(graph, workerCount, { x, y });
  if (shardOverride) {
    for (let i = 0; i < n; i++) plan.shardOf[i] = shardOverride(i);
    for (let sh = 0; sh < workerCount; sh++) {
      let k = plan.shardStart[sh];
      for (let i = 0; i < n; i++) if (plan.shardOf[i] === sh) plan.shardNodes[k++] = i;
    }
  }
  const mass = new Float32Array(n);
  for (let i = 0; i < n; i++) mass[i] = graph.nodes[i].degree + 1;
  const es = new Int32Array(graph.edges.map((e) => e.source));
  const et = new Int32Array(graph.edges.map((e) => e.target));
  const sabX = new SharedArrayBuffer(n * 4), sabY = new SharedArrayBuffer(n * 4);
  new Float32Array(sabX).set(x); new Float32Array(sabY).set(y);
  const px = new Float32Array(sabX), py = new Float32Array(sabY);

  const workers: Array<{ onmessage: (e: MessageEvent<PoolInMessage>) => void; out: PoolOutMessage[] }> = [];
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
        type: "init", workerId: wid, shardCount: plan.shardCount,
        shardOf: plan.shardOf, shardStart: plan.shardStart, shardNodes: plan.shardNodes,
        edgeStart: plan.edgeStart, edgeByShard: plan.edgeByShard,
        es, et, mass, opts: {}, hops: 1, x: px, y: py, sab: true, sabX, sabY,
      },
    } as MessageEvent<PoolInMessage>);
  }

  let alpha = 1;
  const { shardSummaries } = await import("@features/graph/gpu/layout/shard");
  for (let tick = 1; tick <= ticks; tick++) {
    const ax = new Float32Array(n), ay = new Float32Array(n);
    const sum = shardSummaries(plan, px, py, mass);
    const summaries = { comX: sum.comX, comY: sum.comY, mass: sum.mass };
    for (let wid = 0; wid < workerCount; wid++) {
      workers[wid].out.length = 0;
      workers[wid].onmessage({
        data: { type: "step", workerId: wid, epoch: tick, summaries },
      } as MessageEvent<PoolInMessage>);
      const msg = workers[wid].out.find((m) => m.type === "tick");
      if (!msg || msg.type !== "tick") throw new Error("pool worker did not reply");
      const start = plan.shardStart[wid], end = plan.shardStart[wid + 1];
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
    alpha = Math.max(alpha * (1 - opts.alphaDecay), 1e-3);
    for (let i = 0; i < n; i++) {
      const fx = ax[i] - opts.gravity * px[i];
      const fy = ay[i] - opts.gravity * py[i];
      let nvx = vx[i] * 0.9 + fx * alpha;
      let nvy = vy[i] * 0.9 + fy * alpha;
      const speed = Math.hypot(nvx, nvy);
      if (speed > opts.linkDistance) { nvx *= opts.linkDistance / speed; nvy *= opts.linkDistance / speed; }
      vx[i] = nvx; vy[i] = nvy; px[i] += nvx; py[i] += nvy;
    }
  }
  return { x: px, y: py };
}

describe("GPU layout kernel correctness and spread (#272 superseded)", () => {
  it("bounds() reflects current positions after step(), not pre-step cache", () => {
    const g = makeSparseVaultGraph(60, 30, 11);
    const layout = createLayout(g);
    for (let i = 0; i < 3; i++) layout.step();
    expect(layout.bounds()).toEqual(boundsOf(layout.x, layout.y));
  });

  it("node vertex shader scales world-space a_radius by camera zoom k", () => {
    // Screen radius of a world-space disc must be r * k, so zooming scales the disc
    // together with its centre (and matches Canvas2D GraphView).
    expect(NODE_VERTEX_SRC).toMatch(/a_radius\s*\*\s*uCamera\.z|uCamera\.z\s*\*\s*a_radius/);
  });

  it("edge vertex shader flips clip Y like the node shader (edges stay attached to nodes)", () => {
    // world→screen has y down, clip space has y up. NODE_VERTEX_SRC multiplies by
    // vec2(1, -1); if EDGE_VERTEX_SRC does not, every edge is drawn mirrored around
    // the viewport centre and visibly detached from its node discs and labels.
    const flip = /\*\s*vec2\(\s*1\.0\s*,\s*-1\.0\s*\)/;
    expect(NODE_VERTEX_SRC).toMatch(flip);
    expect(EDGE_VERTEX_SRC).toMatch(flip);
    expect(EDGE_VERTEX_SRC).toContain("(worldPos - uCamera.xy) * uCamera.z + uViewport * 0.5");
    expect(NODE_VERTEX_SRC).toContain("(worldPos - uCamera.xy) * uCamera.z + uViewport * 0.5");
  });

  it("antialiases node discs and renders unresolved nodes as hollow rings", () => {
    // Canvas2D has always antialiased circles and drawn unresolved notes as a
    // bg-coloured disc with a 1.5px ring; GPU used a hard discard + solid fill.
    expect(NODE_VERTEX_SRC).toContain("in float a_ring");
    expect(NODE_FRAGMENT_SRC).toContain("fwidth(d)");
    expect(NODE_FRAGMENT_SRC).toContain("1.5 * max(uDpr, 1.0)");
    expect(NODE_FRAGMENT_SRC).toContain("if (v_ring > 0.5)");
  });

  it("dashes broken edges in screen space like GraphView's [5/k, 4/k]", () => {
    expect(EDGE_VERTEX_SRC).toContain("in float a_end");
    expect(EDGE_FRAGMENT_SRC).toContain("mod(v_along, uDash + uGap)");
    expect(EDGE_FRAGMENT_SRC).toContain("if (phase > uDash)");
  });

  it("pool workers apply cross-shard near-field repulsion to nearby nodes in different shards", async () => {
    // Shard 0 = [node 0], Shard 1 = [node 1 at (0,+5), decoy at (0,-500)].
    // Shard 1's centroid lies far BELOW node 0, so the old centroid-only repelFar
    // pushed node 0 UP (fy > 0); true near repulsion from node 1 at (0,+5) pushes
    // node 0 strongly DOWN (fy < -1).

    const x = new Float32Array([0, 0, 0]);
    const y = new Float32Array([0, 5, -500]);
    const shardOf = new Int32Array([0, 1, 1]);
    const shardStart = new Int32Array([0, 1, 3]);
    const shardNodes = new Int32Array([0, 1, 2]);
    const mass = new Float32Array([1, 1, 1]);
    const es = new Int32Array(0), et = new Int32Array(0);

    vi.resetModules();
    const out: PoolOutMessage[] = [];
    const g = globalThis as unknown as { self?: unknown };
    g.self = { postMessage: (msg: PoolOutMessage) => out.push(msg), onmessage: null };
    await import("@features/graph/gpu/layout/pool-worker");
    const onmessage = (g.self as { onmessage: (e: MessageEvent<PoolInMessage>) => void }).onmessage;
    onmessage({
      data: {
        type: "init", workerId: 0, shardCount: 2,
        shardOf, shardStart, shardNodes,
        edgeStart: new Int32Array([0, 0, 0]), edgeByShard: new Int32Array(0),
        es, et, mass, opts: {}, hops: 1, x, y, sab: false,
      },
    } as MessageEvent<PoolInMessage>);
    const { shardSummaries } = await import("@features/graph/gpu/layout/shard");
    const plan = { shardCount: 2, shardOf, shardStart, shardNodes, edgeStart: new Int32Array([0, 0, 0]), edgeByShard: new Int32Array(0), intraEdgeCount: 0, crossEdgeCount: 0 };
    const sum = shardSummaries(plan, x, y, mass);
    out.length = 0;
    onmessage({
      data: { type: "step", epoch: 1, summaries: { comX: sum.comX, comY: sum.comY, mass: sum.mass }, snapshotX: x, snapshotY: y },
    } as MessageEvent<PoolInMessage>);
    const tick = out.find((m) => m.type === "tick");
    expect(tick && tick.type === "tick").toBeTruthy();
    if (!tick || tick.type !== "tick") return;
    expect(tick.fy[0]).toBeLessThan(-1);
  }, 30_000);

  it("4-shard pool converges to a well-separated layout comparable to the single-thread kernel", async () => {
    const graph = makeSparseVaultGraph(640, 120, 7);
    const sync = createLayout(graph);
    sync.stepUntil(300);
    const sq = qualityOf(graph, sync.x, sync.y);

    const pool = await runPoolWorkers(graph, 4, 300);
    const pq = qualityOf(graph, pool.x, pool.y);
    const vp = { width: 1576, height: 908 };
    const cam = fitBounds(pq.b, vp, 40);

    console.log("[layout-quality] sync:", sq, "pool:", pq, "pool fit k:", cam.k);
    for (const q of [sq, pq]) {
      // Nodes must not stack on top of each other: average nearest neighbour at
      // least ~22 world units and <10% of nodes overlapping another disc.
      expect(q.meanNN).toBeGreaterThan(22);
      expect(q.overlapRatio).toBeLessThan(0.1);
      const kFit = fitBounds(q.b, vp, 40).k;
      expect(kFit).toBeGreaterThan(0.2);
      expect(kFit).toBeLessThan(5);
    }
    // Pool must not drift into a different geometry family than single-thread.
    expect(Math.abs(pq.meanNN - sq.meanNN) / sq.meanNN).toBeLessThan(0.2);
  }, 30_000);

  it("RepulsionKernel quadtree forces match exact O(N^2) Coulomb sums (RMS < 3%)", () => {
    // Gold-standard correctness check for tree geometry and aggregation: a mis-sized
    // or mis-centred child box, dropped point, or self-including aggregate produces
    // ~50–80% RMS error, whereas textbook BH at LAYOUT_DEFAULTS.theta stays <2%.
    const n = 256;
    const x = new Float32Array(n);
    const y = new Float32Array(n);
    const mass = new Float32Array(n);
    let s = 0x9e3779b9 >>> 0;
    const rnd = () => {
      s ^= (s << 13) >>> 0; s ^= s >>> 17; s ^= (s << 5) >>> 0; s >>>= 0;
      return s / 4294967296;
    };
    for (let i = 0; i < n; i++) {
      x[i] = (rnd() - 0.5) * 500;
      y[i] = (rnd() - 0.5) * 500;
      mass[i] = 1 + Math.floor(rnd() * 6);
    }
    const kernel = new RepulsionKernel(n, { theta: LAYOUT_DEFAULTS.theta, charge: LAYOUT_DEFAULTS.charge }, mass);
    kernel.build(x, y);
    const fx = new Float32Array(n);
    const fy = new Float32Array(n);
    for (let i = 0; i < n; i++) kernel.computeRepulsion(i, x, y, fx, fy, i);

    let sqErr = 0;
    let sqTrue = 0;
    for (let i = 0; i < n; i++) {
      let bx = 0;
      let by = 0;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const dx = x[j] - x[i];
        const dy = y[j] - y[i];
        const soft = dx * dx + dy * dy + EPS2;
        const f = (LAYOUT_DEFAULTS.charge * mass[j]) / (soft * Math.sqrt(soft));
        bx -= dx * f;
        by -= dy * f;
      }
      const ex = fx[i] - bx;
      const ey = fy[i] - by;
      sqErr += ex * ex + ey * ey;
      sqTrue += bx * bx + by * by;
    }
    const relRms = Math.sqrt(sqErr / sqTrue);
    expect(relRms).toBeGreaterThan(0);
    expect(relRms).toBeLessThan(0.03);
  });
});
