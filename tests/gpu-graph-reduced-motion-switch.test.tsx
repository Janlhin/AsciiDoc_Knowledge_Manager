// @vitest-environment jsdom
/**
 * T-063 motion — live reduced-motion switch (docs/t063-graph-motion.adoc).
 * Switching normal -> reduce must snap the existing motion controller to its
 * targets, not destroy the async layout and start a new simulation.
 *
 * (Mock setup below is shared with gpu-graph-settle-wiring.test.tsx.)
 *
 * Original header of the shared setup: first-settle wiring in the rAF loop.
 *
 * Two changes meet in that one block: #57 refreshes the block-cull bounds and
 * the display-position pick index once the layout settles, and #68/#77 fits the
 * camera on that same settle unless the user has already interacted. The pure
 * helpers are unit-tested elsewhere (`refreshBlockBounds`, `createPickIndex`);
 * these cases pin the view-level wiring so that dropping either side of the
 * merged block fails a test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

import type { GpuGraph } from "../src/features/graph/gpu/types";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const GRAPH: GpuGraph = {
  nodes: [
    { id: "a.adoc", label: "a", resolved: true, degree: 1 },
    { id: "b.adoc", label: "b", resolved: true, degree: 1 },
  ],
  edges: [{ source: 0, target: 1, broken: false }],
};

const calls = {
  refresh: [] as Array<{ x: Float32Array; y: Float32Array }>,
  pick: 0,
  fit: 0,
};
let settled = false;
const targets = {
  count: 2,
  x: Float32Array.from([100, 300]),
  y: Float32Array.from([50, 250]),
  version: 1,
};

function stubLayout() {
  return {
    count: 2,
    x: targets.x,
    y: targets.y,
    vx: new Float32Array(2),
    vy: new Float32Array(2),
    options: {
      seed: 0,
      linkDistance: 40,
      charge: 12,
      gravity: 0.02,
      gridTarget: 96,
      theta: 0.9,
      maxTicks: 300,
      alphaDecay: 0.03,
    },
    alpha: () => 0,
    settled: () => settled,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => ({ minX: 100, minY: 50, maxX: 300, maxY: 250 }),
    fingerprint: () => "",
  };
}

const stop = vi.fn();
let layoutCreates = 0;
const motionCalls: Array<[number, number]> = [];
const mqlListeners = new Set<(e: { matches: boolean }) => void>();
let mqlMatches = false;
const fakeMql = {
  get matches() { return mqlMatches; },
  addEventListener: (_t: string, l: (e: { matches: boolean }) => void) => mqlListeners.add(l),
  removeEventListener: (_t: string, l: (e: { matches: boolean }) => void) => mqlListeners.delete(l),
};
const destroy = vi.fn();

function stubHandle() {
  return {
    mode: "main" as const,
    layout: stubLayout(),
    targets,
    start: () => undefined,
    stop,
    pin: () => undefined,
    unpin: () => undefined,
    wake: () => undefined,
    onTick: () => () => undefined,
    settled: () => settled,
    destroy,
  };
}

const fakeApp = {
  metadata: {
    revision: makeStore(0),
    getGraph: () => ({ nodes: [], edges: [] }),
    getTagMap: () => new Map(),
    getAttachmentMap: () => new Map(),
  },
  workspace: {
    lastActiveFile: makeStore<string | null>(null),
    openFile: vi.fn(),
    openGpuGraph: vi.fn(),
  },
  events: { on: () => () => undefined },
};

let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
const rafCallbacks = new Map<number, FrameRequestCallback>();
let rafCounter = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;

async function flushRaf() {
  const cbs = [...rafCallbacks.values()];
  rafCallbacks.clear();
  await act(async () => {
    for (const cb of cbs) cb(performance.now());
  });
}

beforeEach(async () => {
  vi.resetModules();
  layoutCreates = 0;
  motionCalls.length = 0;
  mqlListeners.clear();
  mqlMatches = false;
  (window as unknown as { matchMedia: unknown }).matchMedia = () => fakeMql;
  calls.refresh = [];
  calls.pick = 0;
  calls.fit = 0;
  settled = false;
  stop.mockClear();
  destroy.mockClear();
  rafCallbacks.clear();
  rafCounter = 0;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafCounter;
    rafCallbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    rafCallbacks.delete(id);
  };

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@features/graph/gpu/model", async () => {
    const actual = await vi.importActual<typeof import("../src/features/graph/gpu/model")>(
      "../src/features/graph/gpu/model",
    );
    return { ...actual, buildGpuGraph: () => GRAPH };
  });
  vi.doMock("@features/graph/gpu/layout-client", () => ({ createAsyncLayout: () => { layoutCreates += 1; return stubHandle(); } }));
  vi.doMock("@features/graph/gpu/culling", async () => {
    const actual = await vi.importActual<typeof import("../src/features/graph/gpu/culling")>(
      "../src/features/graph/gpu/culling",
    );
    return {
      ...actual,
      refreshBlockBounds: (...args: Parameters<typeof actual.refreshBlockBounds>) => {
        calls.refresh.push({ x: Float32Array.from(args[1]), y: Float32Array.from(args[2]) });
        return actual.refreshBlockBounds(...args);
      },
    };
  });
  vi.doMock("@features/graph/gpu/picking", () => ({
    createPickIndex: () => {
      calls.pick += 1;
      return { count: 2, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 };
    },
  }));
  vi.doMock("@features/graph/gpu/camera", () => ({
    screenToWorld: (_c: unknown, _vp: unknown, sx: number, sy: number) => ({ x: sx, y: sy }),
    worldToScreen: (_c: unknown, _vp: unknown, wx: number, wy: number) => ({ x: wx, y: wy }),
    zoomAtCursor: (c: unknown) => c,
    fitBounds: () => {
      calls.fit += 1;
      return { x: 0, y: 0, k: 1 };
    },
    panBy: (c: unknown) => c,
  }));
  vi.doMock("@features/graph/gpu/lod", () => ({ selectLabels: () => [] }));
  vi.doMock("@features/graph/gpu/renderer", () => ({
    GpuGraphRenderer: class {
      available = true;
      capability = { webgl2: true, maxTexture: 4096, budgetBytes: 0, renderer: "FakeGPU" };
      setGraph() {}
      setLayout() {}
      setCamera() {}
      setSelection() {}
      setPalette() {}
      setBlockLayout() {}
      setMotion(t: number, intro: number) {
        motionCalls.push([t, intro]);
      }
      setVisibleBlocks() {}
      rewind() {}
      pinDisplay() {}
      resize() {}
      render() {
        return { nodes: 0, edges: 0, drawCalls: 0, frameMs: 0, gpu: "fake" };
      }
      pick() {
        return -1;
      }
      syncPositions() {}
      destroy() {}
    },
  }));

  const react = await import("react");
  act = react.act;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const { GpuGraphView } = await import("@features/graph/gpu/GpuGraphView");
  await act(async () => {
    root.render(react.createElement(GpuGraphView));
  });
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
});

describe("reduced-motion live switch", () => {
  it("normal -> reduce snaps the existing controller without rebuilding the layout", async () => {
    await flushRaf();
    const createsBefore = layoutCreates;
    const destroysBefore = destroy.mock.calls.length;
    expect(createsBefore).toBeGreaterThan(0);
    // Intro still running before the switch.
    expect(motionCalls.at(-1)?.[1]).toBeLessThan(1);
    await act(async () => {
      mqlMatches = true;
      for (const l of [...mqlListeners]) l({ matches: true });
    });
    await flushRaf();
    // Documented behavior: snap the existing controller to its targets.
    // Observed if this fails: the layout effect re-runs (reducedMotion is a dependency),
    // destroying the async layout and starting a new simulation.
    expect({ creates: layoutCreates, destroys: destroy.mock.calls.length }).toEqual({
      creates: createsBefore,
      destroys: destroysBefore,
    });
    // The existing controller snapped: interpolation and intro both at their end.
    expect(motionCalls.at(-1)).toEqual([1, 1]);
  });
});
