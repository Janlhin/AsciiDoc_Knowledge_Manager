/**
 * Full-physics and deterministic local-wake coverage for the GPU graph layout
 * kernels (single-thread reference + shard pool + motion easing). Pure TS, no
 * DOM / WebGL; a fake worker factory exercises the pool coordinator.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLayout } from "../src/features/graph/gpu/layout";
import { MainLayoutHandle } from "../src/features/graph/gpu/layout/main-handle";
import { PoolLayoutHandle } from "../src/features/graph/gpu/layout/pool-client";
import { decideTier, type ProbeInput } from "../src/features/graph/gpu/layout/tier";
import { collisionPairInto, springPairInto } from "../src/features/graph/gpu/layout/forces";
import { buildAdjacency, localNeighborhood } from "../src/features/graph/gpu/layout/shard";
import {
  ALPHA_MIN,
  WAKE_ALPHA,
  WAKE_HOPS,
  WAKE_TICKS,
  adaptiveDamping,
  nodeCollisionRadius,
  nodeInvMass,
} from "../src/features/graph/gpu/layout/physics";
import { MotionController, WAKE_INTERPOLATION_MS } from "../src/features/graph/gpu/motion";
import type { PoolInMessage, PoolOutMessage, PoolTickMessage } from "../src/features/graph/gpu/layout/protocol";
import type { GpuEdge, GpuGraph, GpuNode } from "../src/features/graph/gpu/types";

function ring(count: number): GpuGraph {
  const nodes: GpuNode[] = Array.from({ length: count }, (_, i) => ({
    id: `n${i}`,
    label: `n${i}`,
    resolved: true,
    degree: 2,
  }));
  const edges: GpuEdge[] = Array.from({ length: count }, (_, i) => ({
    source: i,
    target: (i + 1) % count,
    broken: false,
  }));
  return { nodes, edges };
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= (s << 13) >>> 0;
    s ^= s >>> 17;
    s ^= (s << 5) >>> 0;
    s >>>= 0;
    return s / 4294967296;
  };
}

function randomGraph(n: number, edges: number, seed: number): GpuGraph {
  const rnd = makeRng(seed);
  const degree = new Array<number>(n).fill(0);
  const nodes: GpuNode[] = Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    label: `n${i}`,
    resolved: true,
    degree: 0,
  }));
  const list: GpuEdge[] = [];
  for (let e = 0; e < edges; e++) {
    const a = Math.floor(rnd() * n);
    const b = Math.floor(rnd() * n);
    if (a === b) continue;
    list.push({ source: a, target: b, broken: false });
    degree[a]++;
    degree[b]++;
  }
  for (let i = 0; i < n; i++) nodes[i].degree = degree[i];
  return { nodes, edges: list };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------- force primitives -- */

describe("gpu graph physics — force primitives", () => {
  it("separates overlapping node circles and stays silent once clear", () => {
    const delta = { fx: 0, fy: 0 };
    const r = nodeCollisionRadius(0);
    collisionPairInto(delta, r, r, 0, 0, 2, 0);
    // node i is pushed away from j (negative x)
    expect(delta.fx).toBeLessThan(0);
    expect(delta.fy).toBeCloseTo(0, 10);
    collisionPairInto(delta, r, r, 0, 0, 100, 0);
    expect(delta.fx).toBeCloseTo(0, 10);
    expect(delta.fy).toBeCloseTo(0, 10);
  });

  it("resolves coincident centres deterministically without NaN", () => {
    const delta = { fx: 0, fy: 0 };
    collisionPairInto(delta, 4, 4, 0, 0, 0, 0);
    expect(Number.isFinite(delta.fx)).toBe(true);
    expect(Number.isFinite(delta.fy)).toBe(true);
    expect(delta.fx).toBeLessThan(0);
  });

  it("adds a soft over-length constraint only beyond the edge threshold", () => {
    const short = { fx: 0, fy: 0 };
    const long = { fx: 0, fy: 0 };
    springPairInto(short, 40, 0, 0, 100, 0);
    springPairInto(long, 40, 0, 0, 300, 0);
    expect(long.fx).toBeGreaterThan(short.fx * 3);
    expect(Number.isFinite(long.fx)).toBe(true);
  });

  it("weights inertial mass by degree and damps fast / high-degree nodes more", () => {
    expect(nodeInvMass(0)).toBeGreaterThan(nodeInvMass(20));
    const slowLeaf = adaptiveDamping(0, 0, 0, 40);
    const fastLeaf = adaptiveDamping(160, 0, 0, 40);
    const slowHub = adaptiveDamping(0, 0, 40, 40);
    expect(fastLeaf).toBeLessThan(slowLeaf);
    expect(slowHub).toBeLessThan(slowLeaf);
    expect(slowLeaf).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------ full kernel -- */

describe("gpu graph physics — kernel convergence", () => {
  it("separates initially overlapping nodes up to their collision radius", () => {
    const n = 6;
    const graph: GpuGraph = {
      nodes: Array.from({ length: n }, (_, i) => ({
        id: `n${i}`,
        label: `n${i}`,
        resolved: true,
        degree: 0,
      })),
      edges: [],
    };
    const layout = createLayout(graph, {
      charge: 0,
      gravity: 0,
      linkDistance: 8,
      alphaDecay: 0.005,
      maxTicks: 200,
    });
    for (let i = 0; i < n; i++) {
      layout.x[i] = i * 0.01;
      layout.y[i] = 0;
    }
    layout.stepUntil(120);
    let min = Infinity;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        min = Math.min(min, Math.hypot(layout.x[i] - layout.x[j], layout.y[i] - layout.y[j]));
      }
    }
    expect(min).toBeGreaterThan(2 * nodeCollisionRadius(0));
    expect(layout.fingerprint()).toMatch(/^[0-9a-f]{16}$/);
  });

  it("stays finite and bounded on a dense overlapping cluster with long edges", () => {
    const graph = randomGraph(240, 600, 71);
    const layout = createLayout(graph, { alphaDecay: 0.02 });
    // force a tight overlapping start plus a few deliberately over-stretched edges
    for (let i = 0; i < graph.nodes.length; i++) {
      layout.x[i] = (i % 12) * 0.5;
      layout.y[i] = Math.floor(i / 12) * 0.5;
    }
    layout.stepUntil(180);
    const b = layout.bounds();
    expect(Number.isFinite(b.minX + b.maxX + b.minY + b.maxY)).toBe(true);
    expect(Math.max(b.maxX - b.minX, b.maxY - b.minY)).toBeLessThan(100 * layout.options.linkDistance);
    for (let i = 0; i < layout.count; i++) {
      expect(Number.isFinite(layout.x[i])).toBe(true);
      expect(Number.isFinite(layout.y[i])).toBe(true);
    }
  });

  it("reproduces the same fingerprint after a local wake tick", () => {
    const graph = ring(64);
    const a = createLayout(graph, { seed: 99 });
    const b = createLayout(graph, { seed: 99 });
    a.stepUntil(40);
    b.stepUntil(40);
    a.reheat?.(WAKE_ALPHA);
    b.reheat?.(WAKE_ALPHA);
    const active = Int32Array.from([0, 1, 2, 62, 63]);
    a.stepLocal?.(active);
    b.stepLocal?.(active);
    expect(a.fingerprint()).toBe(b.fingerprint());
  });
});

/* ----------------------------------------------------------- pool wake ---- */

class FakeWorker {
  onmessage: ((event: MessageEvent<PoolOutMessage>) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly posted: PoolInMessage[] = [];
  constructor(public readonly url: URL) {}
  postMessage(msg: PoolInMessage): void {
    this.posted.push(msg);
  }
  terminate(): void {
    // test double
  }
  reply(msg: PoolOutMessage): void {
    this.onmessage?.({ data: msg } as MessageEvent<PoolOutMessage>);
  }
}

function makePool(workers: number, graph: GpuGraph): {
  handle: PoolLayoutHandle;
  fakes: FakeWorker[];
} {
  const fakes: FakeWorker[] = [];
  const factory = (url: URL): Worker => {
    const fake = new FakeWorker(url);
    fakes.push(fake);
    return fake as unknown as Worker;
  };
  const probe: ProbeInput = {
    cores: workers + 1,
    sab: false,
    wasm: false,
    deviceMemoryBytes: 0,
    workerAvailable: true,
  };
  const decision = decideTier(probe, { nodes: graph.nodes.length, edges: graph.edges.length }, {
    forceWorkers: workers,
  });
  const handle = new PoolLayoutHandle(graph, undefined, decision, undefined, { workerFactory: factory });
  for (const fake of fakes) {
    const init = fake.posted.find((m) => m.type === "init");
    if (init && init.type === "init") fake.reply({ type: "ready", workerId: init.workerId });
  }
  return { handle, fakes };
}

/** Reply with non-uniform forces so arrival-order-dependent reduction would show up. */
function replyDeterministic(handle: PoolLayoutHandle, fakes: FakeWorker[], reverse = false): void {
  const order = reverse ? [...fakes].reverse() : fakes;
  for (const fake of order) {
    const step = fake.posted.filter((m) => m.type === "step").at(-1);
    const init = fake.posted.find((m) => m.type === "init");
    if (!step || step.type !== "step" || !init || init.type !== "init") throw new Error("missing step/init");
    const start = init.shardStart[init.workerId];
    const end = init.shardStart[init.workerId + 1];
    const fx = new Float32Array(end - start);
    const fy = new Float32Array(end - start);
    for (let k = start; k < end; k++) {
      fx[k - start] = ((init.shardNodes[k] % 7) - 3) * 0.37;
      fy[k - start] = ((init.shardNodes[k] % 5) - 2) * 0.19;
    }
    const tick: PoolTickMessage = {
      type: "tick",
      workerId: init.workerId,
      epoch: step.epoch,
      fx,
      fy,
      remoteIndex: new Uint32Array(0),
      remoteFx: new Float32Array(0),
      remoteFy: new Float32Array(0),
      stageMs: { buildGridMs: 0, repulsionMs: 0, springsMs: 0 },
    };
    fake.reply(tick);
  }
  // keep handle referenced for clarity
  void handle;
}

describe("gpu graph physics — pool determinism and wake", () => {
  it("reduces worker replies in fixed worker-id order regardless of arrival order", async () => {
    const a = makePool(2, ring(16));
    const b = makePool(2, ring(16));
    a.handle.start();
    b.handle.start();
    await sleep(30);
    replyDeterministic(a.handle, a.fakes, false);
    replyDeterministic(b.handle, b.fakes, true);
    expect(a.handle.targets.x.slice()).toEqual(b.handle.targets.x.slice());
    expect(a.handle.targets.y.slice()).toEqual(b.handle.targets.y.slice());
    expect(a.handle.layout.fingerprint()).toBe(b.handle.layout.fingerprint());
    a.handle.destroy();
    b.handle.destroy();
  });

  it("reheats alpha, narrows integration and refreezes after a bounded local wake", async () => {
    const { handle, fakes } = makePool(2, ring(16));
    handle.freeze();
    expect(handle.layout.alpha()).toBe(1);
    // simulate a settled layout by driving alpha to the floor
    handle.wake([0]);
    expect(handle.layout.alpha()).toBeGreaterThanOrEqual(WAKE_ALPHA);
    expect(handle.stats().frozen).toBe(false);
    await sleep(30);

    const step = fakes[0].posted.find((m) => m.type === "step");
    expect(step?.type).toBe("step");
    expect([...(step?.wakeSet ?? [])].sort((a, b) => a - b)).toEqual([0, 1, 2, 14, 15]);
    expect(handle.targets.localWake).toBe(true);

    const before = { x: handle.targets.x.slice(), y: handle.targets.y.slice() };
    replyDeterministic(handle, fakes);
    for (const i of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]) {
      expect(handle.targets.x[i]).toBe(before.x[i]);
      expect(handle.targets.y[i]).toBe(before.y[i]);
    }
    expect(handle.stats().tickCount).toBe(1);

    // bounded ~100 ms easing window: WAKE_TICKS local ticks, then refreeze
    for (let k = 1; k < WAKE_TICKS; k++) {
      await sleep(25);
      replyDeterministic(handle, fakes);
    }
    await sleep(30);
    expect(handle.stats().tickCount).toBe(WAKE_TICKS);
    expect(handle.stats().frozen).toBe(true);
    expect(handle.targets.localWake).toBe(false);
    handle.destroy();
  }, 5000);
});

/* --------------------------------------------------- tier C local wake ---- */

describe("gpu graph physics — tier C main-handle local wake (#376)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("integrates the neighbourhood, preserves non-neighbours and restores frozen settled alpha", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const graph = ring(16);
    const handle = new MainLayoutHandle(graph);
    handle.layout.stepUntil(300);
    expect(handle.layout.settled()).toBe(true);
    expect(handle.layout.alpha()).toBe(ALPHA_MIN);
    handle.freeze();
    expect(handle.stats().frozen).toBe(true);
    expect(handle.settled()).toBe(true);

    const preAlpha = handle.layout.alpha();
    const beforeX = handle.layout.x.slice();
    const beforeY = handle.layout.y.slice();
    const versionBefore = handle.targets.version;
    const active = new Set(localNeighborhood(buildAdjacency(graph), [0], WAKE_HOPS));
    expect([...active].sort((a, b) => a - b)).toEqual([0, 1, 2, 14, 15]);

    handle.wake([0]);
    expect(handle.layout.alpha()).toBe(WAKE_ALPHA);
    expect(handle.stats().frozen).toBe(false);

    await vi.advanceTimersByTimeAsync(0);
    expect(handle.stats().tickCount).toBe(1);
    expect(handle.targets.localWake).toBe(true);

    await vi.runAllTimersAsync();

    expect(handle.stats().tickCount).toBe(WAKE_TICKS);
    expect(handle.targets.version - versionBefore).toBe(WAKE_TICKS);
    expect(handle.targets.localWake).toBe(false);
    expect(handle.stats().frozen).toBe(true);
    expect(handle.settled()).toBe(true);
    expect(handle.layout.settled()).toBe(true);
    expect(handle.layout.alpha()).toBe(preAlpha);

    let moved = 0;
    for (let i = 0; i < graph.nodes.length; i++) {
      const dx = handle.layout.x[i] - beforeX[i];
      const dy = handle.layout.y[i] - beforeY[i];
      if (active.has(i)) {
        if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) moved += 1;
      } else {
        expect(handle.layout.x[i]).toBe(beforeX[i]);
        expect(handle.layout.y[i]).toBe(beforeY[i]);
      }
      expect(handle.targets.x[i]).toBe(handle.layout.x[i]);
      expect(handle.targets.y[i]).toBe(handle.layout.y[i]);
    }
    expect(moved).toBeGreaterThan(0);
    handle.destroy();
  });
});

/* ---------------------------------------------------------- 100 ms easing -- */

describe("gpu graph physics — neighbour easing", () => {
  it("converges local wake targets in 100 ms and respects reduced motion", () => {
    const targets = { count: 2, x: new Float32Array([0, 0]), y: new Float32Array([0, 0]), version: 0 };
    const motion = new MotionController(2, targets, 0, { reducedMotion: false });
    targets.x[0] = 10;
    targets.y[0] = 0;
    targets.version = 1;
    motion.syncTargets(targets, 0, WAKE_INTERPOLATION_MS);
    expect(motion.t(50)).toBeLessThan(1);
    expect(motion.t(100)).toBe(1);
    expect(motion.displayX(0, 100)).toBeCloseTo(10, 5);

    const instant = new MotionController(2, targets, 0, { reducedMotion: true });
    instant.syncTargets(targets, 0, WAKE_INTERPOLATION_MS);
    expect(instant.t(0)).toBe(1);
    expect(instant.displayX(0, 0)).toBeCloseTo(10, 5);
  });
});
