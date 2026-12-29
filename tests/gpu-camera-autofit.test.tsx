// @vitest-environment jsdom
/**
 * GPU graph camera regression — programmatic settle fit must not burn
 * `interactedRef` permanently, and every rebuilt graph gets its own settle fit
 * unless the user manually panned / zoomed / fitted the current layout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { fitBounds as realFitBounds } from "@features/graph/gpu/camera";
import type { CameraState, GpuGraph } from "@features/graph/gpu/types";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const GLOBAL_GRAPH: GpuGraph = {
  nodes: Array.from({ length: 20 }, (_, i) => ({ id: `g${i}.adoc`, label: `g${i}`, resolved: true, degree: 1 })),
  edges: [],
};
const LOCAL_GRAPH: GpuGraph = {
  nodes: [
    { id: "a.adoc", label: "a", resolved: true, degree: 1 },
    { id: "b.adoc", label: "b", resolved: true, degree: 1 },
  ],
  edges: [{ source: 0, target: 1, broken: false }],
};

const VIEWPORT = { width: 900, height: 600, dpr: 1 };
const BOUNDS = {
  global: { minX: -500, minY: -350, maxX: 500, maxY: 350 },
  local: { minX: -80, minY: -40, maxX: 80, maxY: 40 },
};

let currentGraph: GpuGraph = GLOBAL_GRAPH;
let settled = false;
const fitSpy = vi.fn();
let lastCamera: CameraState = { x: 0, y: 0, k: 1 };

function stubLayout() {
  return {
    count: currentGraph.nodes.length,
    x: new Float32Array(currentGraph.nodes.length),
    y: new Float32Array(currentGraph.nodes.length),
    vx: new Float32Array(currentGraph.nodes.length),
    vy: new Float32Array(currentGraph.nodes.length),
    options: {
      seed: 1, linkDistance: 40, charge: 24, gravity: 0.01,
      gridTarget: 96, theta: 1.15, maxTicks: 300, alphaDecay: 0.03,
    },
    alpha: () => 0,
    settled: () => settled,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => (currentGraph === GLOBAL_GRAPH ? BOUNDS.global : BOUNDS.local),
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
    lastActiveFile: makeStore<string | null>("a.adoc"),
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
  currentGraph = GLOBAL_GRAPH;
  settled = false;
  fitSpy.mockClear();
  lastCamera = { x: 0, y: 0, k: 1 };
  rafCallbacks.clear();
  rafCounter = 0;
  localStorage.clear();
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafCounter;
    rafCallbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    rafCallbacks.delete(id);
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: VIEWPORT.width, bottom: VIEWPORT.height,
    width: VIEWPORT.width, height: VIEWPORT.height, toJSON: () => ({}),
  } as DOMRect));

  // Reduced motion on: programmatic settle fits snap to the target (no camera
  // tween), which keeps this lifecycle test's one-frame camera assertions valid.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      query,
      matches: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@features/graph/gpu/model", async () => {
    const actual = await vi.importActual<typeof import("../src/features/graph/gpu/model")>("../src/features/graph/gpu/model");
    return {
      ...actual,
      buildGpuGraph: (input: { prefs: { mode: string } }) => {
        currentGraph = input.prefs.mode === "local" ? LOCAL_GRAPH : GLOBAL_GRAPH;
        return currentGraph;
      },
    };
  });
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => ({
      mode: "main" as const,
      layout: stubLayout(),
      targets: { count: currentGraph.nodes.length, x: new Float32Array(currentGraph.nodes.length), y: new Float32Array(currentGraph.nodes.length), version: 0 },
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
    createPickIndex: () => ({ count: currentGraph.nodes.length, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }),
  }));
  vi.doMock("@features/graph/gpu/camera", async () => {
    const actual = await vi.importActual<typeof import("../src/features/graph/gpu/camera")>("../src/features/graph/gpu/camera");
    return {
      ...actual,
      fitBounds: (...args: Parameters<typeof actual.fitBounds>) => {
        fitSpy(...args);
        return actual.fitBounds(...args);
      },
    };
  });
  vi.doMock("@features/graph/gpu/lod", () => ({ selectLabels: () => [] }));
  vi.doMock("@features/graph/gpu/renderer", () => ({
    GpuGraphRenderer: class {
      available = true;
      capability = { webgl2: true, maxTexture: 4096, budgetBytes: 0, renderer: "FakeGPU" };
      setGraph() {}
      setLayout() {}
      setCamera(c: CameraState) { lastCamera = c; }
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
      render() { return { nodes: 0, edges: 0, drawCalls: 0, frameMs: 0, gpu: "fake" }; }
      pick() { return -1; }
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
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
});

describe("GPU settle auto-fit lifecycle", () => {
  it("re-fits after a layout rebuild instead of burning interactedRef on the first programmatic fit", async () => {
    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(1);
    expect(lastCamera.k).toBeCloseTo(realFitBounds(BOUNDS.global, VIEWPORT, 40).k, 6);
    expect(lastCamera.k).toBeGreaterThan(0.15);

    // Rebuild to a different graph (switch to local mode) and settle again.
    settled = false;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-mode-local"]')!.click();
    });
    await flushRaf();
    // Not settled yet: no premature fit on exploding initial positions.
    expect(fitSpy).toHaveBeenCalledTimes(1);

    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(2);
    expect(lastCamera.k).toBeCloseTo(realFitBounds(BOUNDS.local, VIEWPORT, 40).k, 6);
  });

  it("still respects user wheel interaction before settle on the current layout", async () => {
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]')!;
    await act(async () => {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
    });
    settled = true;
    await flushRaf();
    expect(fitSpy).toHaveBeenCalledTimes(0);
  });
});
