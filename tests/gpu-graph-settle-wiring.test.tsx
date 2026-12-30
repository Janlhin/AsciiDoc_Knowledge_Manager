// @vitest-environment jsdom
/**
 * T-063 motion recovery — first-settle wiring in the rAF loop.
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
  calls.refresh = [];
  calls.pick = 0;
  calls.fit = 0;
  settled = false;
  stop.mockClear();
  destroy.mockClear();
  rafCallbacks.clear();
  rafCounter = 0;
  localStorage.clear();
  // Real laid-out container size so the settle auto-fit sees a non-degenerate viewport.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 150, width: 300, height: 150, toJSON: () => ({}),
  } as DOMRect));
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
  vi.doMock("@features/graph/gpu/layout-client", () => ({ createAsyncLayout: () => stubHandle() }));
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
      setMotion() {}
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
  vi.restoreAllMocks();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
});

describe("first settle wiring (#57 cull/pick refresh + #77 autofit)", () => {
  it("refreshes cull bounds and the pick index from display positions, then fits once", async () => {
    // Mount builds the first pick index; only what happens at settle matters here.
    await flushRaf();
    const pickBefore = calls.pick;
    expect(calls.refresh).toHaveLength(0);
    expect(calls.fit).toBe(0);

    settled = true;
    await flushRaf();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(calls.refresh).toHaveLength(1);
    expect(calls.pick).toBe(pickBefore + 1);
    expect(calls.fit).toBe(1);
    // Bounds describe what is drawn: at settle time the intro interpolation has
    // not reached the targets yet, so the refresh must not read raw targets.
    const [{ x, y }] = calls.refresh;
    expect(x).toHaveLength(2);
    expect(Array.from(x)).not.toEqual(Array.from(targets.x));
    expect(Array.from(y)).not.toEqual(Array.from(targets.y));

    // Settle work runs once, not every frame.
    await flushRaf();
    expect(calls.refresh).toHaveLength(1);
    expect(calls.pick).toBe(pickBefore + 1);
    expect(calls.fit).toBe(1);
  });

  it("keeps the user's viewport after interaction but still refreshes cull and pick", async () => {
    await flushRaf();
    const pickBefore = calls.pick;
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]');
    expect(canvas).not.toBeNull();
    await act(async () => {
      canvas!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
    });

    settled = true;
    await flushRaf();
    expect(calls.refresh).toHaveLength(1);
    expect(calls.pick).toBe(pickBefore + 1);
    expect(calls.fit).toBe(0);
  });
});
