/**
 * T-063 GPU graph view — layout kernel tests: determinism, bounds stability,
 * finiteness and a single-tick cost sample. Pure TS, no DOM / WebGL.
 */
import { describe, expect, it } from "vitest";
import { createLayout } from "@features/graph/gpu/layout";
import { createAsyncLayout } from "@features/graph/gpu/layout-client";
import type { GpuEdge, GpuGraph, GpuNode, LayoutState } from "@features/graph/gpu/types";

/** deterministic PRNG for fixtures only — the layout itself uses its own xorshift. */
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeGraph(n: number, edgeCount: number, seed: number): GpuGraph {
  const rnd = makeRng(seed);
  const degree = new Array<number>(n).fill(0);
  const nodes: GpuNode[] = [];
  for (let i = 0; i < n; i++) {
    nodes.push({ id: `n${i}`, label: `n${i}`, resolved: true, degree: 0 });
  }
  const edges: GpuEdge[] = [];
  for (let e = 0; e < edgeCount; e++) {
    const a = Math.floor(rnd() * n);
    const b = Math.floor(rnd() * n);
    if (a === b) continue;
    edges.push({ source: a, target: b, broken: false });
    degree[a]++;
    degree[b]++;
  }
  for (let i = 0; i < n; i++) nodes[i].degree = degree[i];
  return { nodes, edges };
}

/**
 * Star fixture for #145: one high-degree hub tethered to many leaves, plus
 * isolated nodes. This is the shape that used to eject the hub into a
 * multi-thousand-unit velocity and NaN out the layout.
 */
function makeStarGraph(n: number, leaves: number): GpuGraph {
  const degree = new Array<number>(n).fill(0);
  const nodes: GpuNode[] = [];
  for (let i = 0; i < n; i++) {
    nodes.push({ id: `n${i}`, label: `n${i}`, resolved: true, degree: 0 });
  }
  const edges: GpuEdge[] = [];
  for (let t = 1; t <= leaves; t++) {
    edges.push({ source: 0, target: t, broken: false });
    degree[0]++;
    degree[t]++;
  }
  for (let i = 0; i < n; i++) nodes[i].degree = degree[i];
  return { nodes, edges };
}

function radiusStats(layout: LayoutState): { side: number; stdR: number; maxR: number; maxV: number; nonFinite: number } {
  const n = layout.count;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const radii = new Array<number>(n);
  let maxV = 0;
  let nonFinite = 0;
  for (let i = 0; i < n; i++) {
    const x = layout.x[i];
    const y = layout.y[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) nonFinite++;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    radii[i] = Math.hypot(x, y);
    maxV = Math.max(maxV, Math.hypot(layout.vx[i], layout.vy[i]));
  }
  const side = Math.max(maxX - minX, maxY - minY);
  const meanR = radii.reduce((s, v) => s + v, 0) / n;
  const stdR = Math.sqrt(radii.reduce((s, v) => s + (v - meanR) ** 2, 0) / n);
  return { side, stdR, maxR: Math.max(...radii), maxV, nonFinite };
}

describe("gpu graph layout — determinism", () => {
  it("same graph + same seed ⇒ identical fingerprint and element-wise positions", () => {
    const graph = makeGraph(10_000, 20_000, 42);
    const a = createLayout(graph, { seed: 1234 });
    const b = createLayout(graph, { seed: 1234 });
    a.stepUntil(300);
    b.stepUntil(300);

    expect(a.fingerprint()).toBe(b.fingerprint());
    for (let i = 0; i < a.count; i++) {
      expect(a.x[i]).toBe(b.x[i]);
      expect(a.y[i]).toBe(b.y[i]);
    }
  }, 30_000);

  it("different seed ⇒ different fingerprint", () => {
    const graph = makeGraph(10_000, 20_000, 42);
    const a = createLayout(graph, { seed: 1 });
    const b = createLayout(graph, { seed: 2 });
    a.stepUntil(300);
    b.stepUntil(300);
    expect(a.fingerprint()).not.toBe(b.fingerprint());
  }, 30_000);

  it("all positions stay finite after settling", () => {
    // 2k nodes: finiteness is a property of the integrator, not of graph size,
    // and 10k × 1000 ticks exceeded the default 5s budget on CI.
    const graph = makeGraph(2_000, 4_000, 7);
    const layout = createLayout(graph);
    layout.stepUntil(1000);
    for (let i = 0; i < layout.count; i++) {
      expect(Number.isFinite(layout.x[i])).toBe(true);
      expect(Number.isFinite(layout.y[i])).toBe(true);
    }
  }, 20_000);

  it("bounds neither collapse to a point nor explode after 1000 ticks", () => {
    const graph = makeGraph(1_000, 2_000, 99);
    const layout = createLayout(graph);
    layout.stepUntil(1000);
    const b = layout.bounds();
    const side = Math.max(b.maxX - b.minX, b.maxY - b.minY);
    const link = layout.options.linkDistance;
    expect(side).toBeGreaterThan(link);
    expect(side).toBeLessThan(100 * link);
  });

  it("alpha decays toward the floor and settles", () => {
    const graph = makeGraph(500, 1_000, 5);
    const layout = createLayout(graph, { alphaDecay: 0.03 });
    const first = layout.alpha();
    layout.stepUntil(layout.options.maxTicks);
    expect(layout.alpha()).toBeLessThan(first);
    expect(layout.settled()).toBe(true);
  });
});

describe("gpu graph layout — #145 collapse and ejection guards", () => {
  it("high-degree hub stays bounded instead of being flung across the graph", () => {
    const graph = makeStarGraph(300, 150);
    const layout = createLayout(graph, { seed: 1234 });
    layout.stepUntil(300);
    const s = radiusStats(layout);
    const link = layout.options.linkDistance;
    expect(s.nonFinite).toBe(0);
    // measured 141 at link=40; the old integrator ejected the hub to Infinity/NaN
    expect(s.maxR).toBeLessThan(6 * link);
    // spread across the disk, not stacked at the origin
    expect(s.stdR).toBeGreaterThan(0.5 * link);
    expect(s.side).toBeGreaterThan(link);
    // per-tick speed clamp holds even after settle
    expect(s.maxV).toBeLessThanOrEqual(link);
  });

  it("clamp caps the first-tick speed on a force spike", () => {
    const graph = makeStarGraph(300, 150);
    const layout = createLayout(graph, { seed: 1234 });
    layout.step();
    const link = layout.options.linkDistance;
    for (let i = 0; i < layout.count; i++) {
      expect(Math.abs(layout.vx[i])).toBeLessThanOrEqual(link);
      expect(Math.abs(layout.vy[i])).toBeLessThanOrEqual(link);
    }
  });

  it("a ~600-node sparse graph settles spread out, not into a tight ring", () => {
    const graph = makeGraph(601, 173, 1);
    const layout = createLayout(graph, { seed: 1234 });
    layout.stepUntil(300);
    const s = radiusStats(layout);
    const link = layout.options.linkDistance;
    expect(s.nonFinite).toBe(0);
    // old 12 / 0.02 balance collapsed this fixture to a ~217-unit bbox
    expect(s.side).toBeGreaterThan(6 * link);
    expect(s.side).toBeLessThan(20 * link);
    expect(s.stdR).toBeGreaterThan(0.6 * link);
  });
});

describe("gpu graph layout — 100k single-tick cost", () => {
  it("samples 20 ticks, reports median / p95 (informational, no hard ceiling)", () => {
    const graph = makeGraph(100_000, 200_000, 20261128);
    const layout = createLayout(graph);

    for (let i = 0; i < 5; i++) layout.step(); // warmup

    const samples: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      layout.step();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    const p95 = samples[Math.min(samples.length - 1, Math.ceil(samples.length * 0.95) - 1)];
    console.log(
      `[perf] 100k nodes / 200k edges single tick: median=${median.toFixed(2)}ms p95=${p95.toFixed(2)}ms`,
    );

    // sanity guard: nothing runaway (real target ≤8ms, reported separately in the receipt)
    expect(median).toBeLessThan(1000);
    for (let i = 0; i < layout.count; i++) {
      expect(Number.isFinite(layout.x[i])).toBe(true);
      expect(Number.isFinite(layout.y[i])).toBe(true);
    }
  }, 60_000);
});

describe("gpu graph async layout — worker fallback", () => {
  it("degrades to main mode without a Worker and fires onTick", async () => {
    const graph = makeGraph(500, 1_000, 5);
    const handle = createAsyncLayout(graph, { seed: 1234 });
    expect(handle.mode).toBe("main");

    let ticks = 0;
    const off = handle.onTick(() => ticks++);
    handle.start();
    await sleep(80);
    expect(ticks).toBeGreaterThan(0);

    handle.stop();
    off();
    handle.destroy();
    handle.destroy(); // idempotent
  });

  it("main-mode async fingerprint matches the sync kernel after one tick", async () => {
    const graph = makeGraph(500, 1_000, 5);
    const handle = createAsyncLayout(graph, { seed: 1234 });
    const sync = createLayout(graph, { seed: 1234 });

    const firstTick = new Promise<void>((resolve) => handle.onTick(() => resolve()));
    handle.start();
    await firstTick;
    sync.step();

    expect(handle.layout.fingerprint()).toBe(sync.fingerprint());
    handle.destroy();
  });
});
