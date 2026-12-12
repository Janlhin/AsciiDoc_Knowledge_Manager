// @vitest-environment jsdom
/**
 * Regression for the reduced-motion toggle in the GPU graph view.
 *
 * Contract: `prefers-reduced-motion` is an *initial* option for the motion
 * controller. Flipping it at runtime must only snap the motion layer to the
 * current layout targets (the dedicated `setReducedMotion` effect); it must not
 * tear down and re-create the async layout, which resets positions and forces a
 * full re-settle.
 *
 * The assertion is behavioural, not textual: the layout client is counted, so a
 * re-introduced `dep -> layout rebuild` fails here even if the dependency array
 * is spelled differently.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const layoutSpy = { create: vi.fn() };
const handleSpy = { start: vi.fn(), stop: vi.fn(), destroy: vi.fn() };
const motionSpy = {
  ctor: vi.fn(),
  setReducedMotion: vi.fn(),
};
const cameraSpy = { fitBounds: vi.fn() };

let mediaMatches = false;
let mediaListeners: Array<() => void> = [];

function stubLayout() {
  return {
    count: 0,
    x: new Float32Array(0),
    y: new Float32Array(0),
    vx: new Float32Array(0),
    vy: new Float32Array(0),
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
    settled: () => true,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => ({ minX: 0, minY: 0, maxX: 1, maxY: 1 }),
    fingerprint: () => "",
  };
}

function stubHandle() {
  return {
    mode: "main" as const,
    layout: stubLayout(),
    targets: { count: 0, x: new Float32Array(0), y: new Float32Array(0), version: 0 },
    start: handleSpy.start,
    stop: handleSpy.stop,
    pin: () => undefined,
    unpin: () => undefined,
    onTick: () => () => undefined,
    settled: () => true,
    destroy: handleSpy.destroy,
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
let createElement: typeof import("react").createElement;
let createRootFn: typeof import("react-dom/client").createRoot;
let GpuGraphViewComponent: typeof import("../src/features/graph/gpu/GpuGraphView").GpuGraphView;
const rafIds = new Set<number>();
let rafCounter = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;

/** matchMedia stub whose `(prefers-reduced-motion: reduce)` result we control. */
function installMatchMedia() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      media: query,
      get matches() {
        return query.includes("prefers-reduced-motion") ? mediaMatches : false;
      },
      onchange: null,
      addEventListener: (_type: string, cb: () => void) => {
        mediaListeners.push(cb);
      },
      removeEventListener: (_type: string, cb: () => void) => {
        mediaListeners = mediaListeners.filter((entry) => entry !== cb);
      },
      addListener: (cb: () => void) => {
        mediaListeners.push(cb);
      },
      removeListener: (cb: () => void) => {
        mediaListeners = mediaListeners.filter((entry) => entry !== cb);
      },
      dispatchEvent: () => true,
    }),
  });
}

async function mountView() {
  root = createRootFn(host);
  await act(async () => {
    root.render(createElement(GpuGraphViewComponent));
  });
}

/** Flip the OS preference and deliver the `change` event like a real browser. */
async function setReducedMotionPref(next: boolean) {
  mediaMatches = next;
  const listeners = [...mediaListeners];
  await act(async () => {
    for (const listener of listeners) listener();
  });
}

beforeEach(async () => {
  vi.resetModules();
  layoutSpy.create.mockClear();
  handleSpy.start.mockClear();
  handleSpy.stop.mockClear();
  handleSpy.destroy.mockClear();
  motionSpy.ctor.mockClear();
  motionSpy.setReducedMotion.mockClear();
  cameraSpy.fitBounds.mockClear();
  cameraSpy.fitBounds.mockImplementation(() => ({ x: 0, y: 0, k: 1 }));
  mediaMatches = false;
  mediaListeners = [];
  rafIds.clear();

  // jsdom has no rAF pacing loop here; the view re-queues one callback per frame.
  globalThis.requestAnimationFrame = () => {
    const id = ++rafCounter;
    rafIds.add(id);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    rafIds.delete(id);
  };
  installMatchMedia();

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({
    GraphView: () => createElement("div", { "data-testid": "fallback-graph-view" }),
  }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: (...args: unknown[]) => {
      layoutSpy.create(...args);
      return stubHandle();
    },
  }));
  vi.doMock("@features/graph/gpu/picking", () => ({
    createPickIndex: () => ({ count: 0, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }),
  }));
  vi.doMock("@features/graph/gpu/camera", () => ({
    screenToWorld: (_c: unknown, _vp: unknown, sx: number, sy: number) => ({ x: sx, y: sy }),
    worldToScreen: (_c: unknown, _vp: unknown, wx: number, wy: number) => ({ x: wx, y: wy }),
    zoomAtCursor: (c: unknown) => c,
    fitBounds: cameraSpy.fitBounds,
    panBy: (c: unknown) => c,
  }));
  vi.doMock("@features/graph/gpu/lod", () => ({ selectLabels: () => [] }));
  vi.doMock("@features/graph/gpu/renderer", () => ({
    GpuGraphRenderer: class {
      available = true;
      capability = { webgl2: true, maxTexture: 4096, budgetBytes: 1 << 20, reason: null };
      constructor() {}
      setGraph() {}
      setLayout() {}
      setCamera() {}
      setSelection() {}
      setPalette() {}
      setBlockLayout() {}
      resize() {}
      render() {
        return { nodes: 0, edges: 0, drawCalls: 0, frameMs: 0, gpu: "fake" };
      }
      pick() {
        return -1;
      }
      syncPositions() {}
      rewind() {}
      destroy() {}
    },
  }));
  // Track what the view hands the motion layer, while keeping the real maths.
  vi.doMock("@features/graph/gpu/motion", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/features/graph/gpu/motion")>();
    class TrackedMotionController extends actual.MotionController {
      constructor(...args: ConstructorParameters<typeof actual.MotionController>) {
        super(...args);
        motionSpy.ctor(args[3]?.reducedMotion ?? false);
      }
      setReducedMotion(reduced: boolean, now: number) {
        motionSpy.setReducedMotion(reduced, now);
        super.setReducedMotion(reduced, now);
      }
    }
    return { ...actual, MotionController: TrackedMotionController };
  });

  const react = await import("react");
  act = react.act;
  const { createElement: create } = react;
  createElement = create;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  createRootFn = createRoot;

  host = document.createElement("div");
  document.body.appendChild(host);

  const { GpuGraphView } = await import("@features/graph/gpu/GpuGraphView");
  GpuGraphViewComponent = GpuGraphView;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
});

describe("gpu-graph reduced motion", () => {
  it("snaps the motion layer on a live switch without rebuilding the async layout", async () => {
    await mountView();
    // Mount settles to a stable layout; the baseline is whatever it took.
    // (More than one creation is pre-existing mount behaviour: the renderer
    // becomes available and the layout is bound once it exists.)
    const creates = layoutSpy.create.mock.calls.length;
    const starts = handleSpy.start.mock.calls.length;
    const destroys = handleSpy.destroy.mock.calls.length;
    expect(creates).toBeGreaterThan(0);
    expect(motionSpy.ctor).toHaveBeenLastCalledWith(false);

    await setReducedMotionPref(true);

    // The live switch reaches the motion layer...
    expect(motionSpy.setReducedMotion).toHaveBeenCalledWith(true, expect.any(Number));
    // ...and the layout is untouched: no extra destroy/creation/start.
    expect(layoutSpy.create).toHaveBeenCalledTimes(creates);
    expect(handleSpy.destroy).toHaveBeenCalledTimes(destroys);
    expect(handleSpy.start).toHaveBeenCalledTimes(starts);

    await setReducedMotionPref(false);

    expect(motionSpy.setReducedMotion).toHaveBeenLastCalledWith(false, expect.any(Number));
    expect(layoutSpy.create).toHaveBeenCalledTimes(creates);
    expect(handleSpy.destroy).toHaveBeenCalledTimes(destroys);
    expect(handleSpy.start).toHaveBeenCalledTimes(starts);
  });

  it("still seeds the initial motion state from the preference at mount", async () => {
    mediaMatches = true;
    await mountView();

    const creates = layoutSpy.create.mock.calls.length;
    const destroys = handleSpy.destroy.mock.calls.length;
    expect(motionSpy.ctor).toHaveBeenLastCalledWith(true);
    expect(creates).toBeGreaterThan(0);

    // Switching the preference off is also layout-neutral.
    await setReducedMotionPref(false);
    expect(motionSpy.setReducedMotion).toHaveBeenLastCalledWith(false, expect.any(Number));
    expect(layoutSpy.create).toHaveBeenCalledTimes(creates);
    expect(handleSpy.destroy).toHaveBeenCalledTimes(destroys);
  });
});
