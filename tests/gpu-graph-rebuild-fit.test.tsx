// @vitest-environment jsdom
/**
 * #68/#145/#256 regression: auto-fit must be armed per layout, not once per
 * component mount. After a rebuild (e.g. switching to global mode) the new
 * settled bbox gets its own fit; an explicit user pan/zoom/fit still owns the
 * viewport for the current layout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { fitBounds as realFitBounds } from "@features/graph/gpu/camera";
import type { CameraState, GpuGraph } from "@features/graph/gpu/types";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const SMALL_GRAPH: GpuGraph = {
  nodes: [
    { id: "a.adoc", label: "a", resolved: true, degree: 1 },
    { id: "b.adoc", label: "b", resolved: true, degree: 1 },
  ],
  edges: [{ source: 0, target: 1, broken: false }],
};
const GLOBAL_GRAPH: GpuGraph = {
  nodes: Array.from({ length: 645 }, (_, i) => ({
    id: `n${i}.adoc`,
    label: `n${i}`,
    resolved: true,
    degree: i % 5,
  })),
  edges: Array.from({ length: 204 }, (_, i) => ({
    source: i % 645,
    target: (i * 3 + 7) % 645,
    broken: i % 17 === 0,
  })),
};

const VIEWPORT = { width: 900, height: 600, dpr: 1 };
const BOUNDS = {
  small: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
  global: { minX: -140, minY: -130, maxX: 180, maxY: 160 },
};

let currentGraph: GpuGraph = SMALL_GRAPH;
let settled = false;
const fitSpy = vi.fn();
let lastCamera: CameraState = { x: 0, y: 0, k: 1 };

const targets = {
  count: 645,
  x: new Float32Array(645),
  y: new Float32Array(645),
  version: 1,
};

function stubLayout(label: "small" | "global") {
  return {
    count: currentGraph.nodes.length,
    x: targets.x,
    y: targets.y,
    vx: new Float32Array(645),
    vy: new Float32Array(645),
    options: {
      seed: 0,
      linkDistance: 40,
      charge: 24,
      gravity: 0.01,
      gridTarget: 96,
      theta: 1.15,
      maxTicks: 300,
      alphaDecay: 0.03,
    },
    alpha: () => 0,
    settled: () => settled,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => BOUNDS[label],
    fingerprint: () => "",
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
let rect: DOMRect;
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
  currentGraph = SMALL_GRAPH;
  settled = false;
  lastCamera = { x: 0, y: 0, k: 1 };
  fitSpy.mockClear();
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
  rect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: VIEWPORT.width,
    bottom: VIEWPORT.height,
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    toJSON: () => ({}),
  } as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => rect);

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@features/graph/gpu/model", async () => {
    const actual = await vi.importActual<typeof import("../src/features/graph/gpu/model")>(
      "../src/features/graph/gpu/model",
    );
    return { ...actual, buildGpuGraph: () => currentGraph };
  });
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => ({
      mode: "main",
      layout: stubLayout(currentGraph === SMALL_GRAPH ? "small" : "global"),
      targets,
      start: () => undefined,
      stop: () => undefined,
      pin: () => undefined,
      unpin: () => undefined,
      wake: () => undefined,
      onTick: () => () => undefined,
      settled: () => settled,
      destroy: () => undefined,
    }),
  }));
  vi.doMock("@features/graph/gpu/picking", () => ({
    createPickIndex: () => ({ count: 645, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }),
  }));
  vi.doMock("@features/graph/gpu/camera", () => ({
    screenToWorld: (_c: unknown, _vp: unknown, sx: number, sy: number) => ({ x: sx, y: sy }),
    worldToScreen: (_c: unknown, _vp: unknown, wx: number, wy: number) => ({ x: wx, y: wy }),
    zoomAtCursor: (c: unknown) => c,
    fitBounds: (...args: Parameters<typeof realFitBounds>) => {
      fitSpy(...args);
      return realFitBounds(...args);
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
      setCamera(c: CameraState) {
        lastCamera = c;
      }
      setSelection() {}
      setPalette() {}
      setBlockLayout() {}
      setMotion() {}
      setVisibleBlocks() {}
      setVisibleEdgeBlocks() {}
      setNodeScale() {}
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
  await flushRaf();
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

describe("gpu graph settle autofit across rebuilds", () => {
  it("re-arms auto-fit on a mode switch so the 645-node graph fills the viewport", async () => {
    // First (small) layout settles and fits — programmatic fit must not burn
    // the user-interaction flag for the next layout.
    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(1);
    expect(fitSpy).toHaveBeenLastCalledWith(BOUNDS.small, VIEWPORT, 40);

    // Switch away and back to global mode: new graph / new layout, not yet settled.
    settled = false;
    currentGraph = GLOBAL_GRAPH;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-mode-local"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-mode-global"]')!.click();
    });
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(1);

    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(2);
    expect(fitSpy).toHaveBeenLastCalledWith(BOUNDS.global, VIEWPORT, 40);

    const b = BOUNDS.global;
    const bw = b.maxX - b.minX;
    const bh = b.maxY - b.minY;
    const expected = realFitBounds(b, VIEWPORT, 40);
    expect(lastCamera).toEqual(expected);
    expect(Math.max((bw * lastCamera.k) / (VIEWPORT.width - 80), (bh * lastCamera.k) / (VIEWPORT.height - 80))).toBeCloseTo(1, 5);
  });

  it("preserves a user-set viewport over the settle of the current layout", async () => {
    settled = false;
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]');
    await act(async () => {
      canvas!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
    });
    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(0);
  });

  it("ignores a degenerate resize instead of clamping the fit to MIN_K", async () => {
    rect = { ...rect, width: 0, height: 0, right: 0, bottom: 0 };
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(1);
    expect(fitSpy).toHaveBeenLastCalledWith(BOUNDS.small, VIEWPORT, 40);
    expect(lastCamera.k).toBeGreaterThan(0.15);
  });
});
