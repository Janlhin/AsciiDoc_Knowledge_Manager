// @vitest-environment jsdom
/**
 * F-03 idle-render regression for the GPU graph view.
 *
 * Contract: once the layout has settled and the motion layer is at rest, an
 * idle loop must NOT keep calling `render()` (and the label overlay) every
 * rAF. The GL frame and the labels only redraw again when something that can
 * change the picture happens — a camera pan/zoom, hover/selection/box change,
 * resize, a context restore, or the reduced-motion switch.
 *
 * The layout client, renderer, camera and pick index are stubbed the same way
 * `gpu-graph-view.test.tsx` and `gpu-graph-settle-wiring.test.tsx` do; the motion
 * controller is tracked so its "still animating" gate can be driven explicitly.
 * `selectLabels` is counted as the label-overlay draw proxy: it runs once per
 * `drawLabels()` invocation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const renderSpy = vi.fn(() => ({
  nodes: 0,
  edges: 0,
  drawCalls: 0,
  frameMs: 0,
  gpu: "fake",
}));
const labelsSpy = vi.fn(() => [] as number[]);
/** Hooks handed to the stub renderer by the view's creation effect. */
let rendererHooks: {
  onContextLost?: () => void;
  onContextRestored?: () => void;
  onContextRestoreFailed?: () => void;
} = {};
const handleSpy = {
  start: vi.fn(),
  stop: vi.fn(),
  destroy: vi.fn(),
  pin: vi.fn(),
  unpin: vi.fn(),
  wake: vi.fn(),
};

/** Controlled by the tests: whether the motion layer reports "still animating". */
let motionSettled = true;
/** Controlled by the tests: whether the layout handle reports settled. */
let layoutSettled = true;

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
    settled: () => layoutSettled,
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
    pin: handleSpy.pin,
    unpin: handleSpy.unpin,
    wake: handleSpy.wake,
    onTick: () => () => undefined,
    settled: () => layoutSettled,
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
const rafCallbacks = new Map<number, FrameRequestCallback>();
let rafCounter = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;
/** Fake 2d context so `drawLabels` proceeds past the getContext guard in jsdom. */
let labelFillText: ReturnType<typeof vi.fn>;
let getContextSpy: ReturnType<typeof vi.spyOn> | null = null;

/** Run every queued rAF callback; the view re-queues one per frame. */
async function flushRaf() {
  const callbacks = [...rafCallbacks.values()];
  rafCallbacks.clear();
  await act(async () => {
    for (const cb of callbacks) cb(performance.now());
  });
}

beforeEach(async () => {
  vi.resetModules();
  renderSpy.mockClear();
  labelsSpy.mockClear();
  handleSpy.start.mockClear();
  handleSpy.stop.mockClear();
  handleSpy.destroy.mockClear();
  handleSpy.pin.mockClear();
  handleSpy.unpin.mockClear();
  handleSpy.wake.mockClear();
  motionSettled = true;
  layoutSettled = true;
  rendererHooks = {};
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

  // Reduced motion on: fits snap (no camera tween), so the idle-render contract
  // holds after settle without a transient glide waking the idle loop.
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
  vi.doMock("@features/graph/GraphView", () => ({
    GraphView: () => createElement("div", { "data-testid": "fallback-graph-view" }),
  }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => stubHandle(),
  }));
  vi.doMock("@features/graph/gpu/picking", () => ({
    createPickIndex: () => ({ count: 0, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }),
  }));
  vi.doMock("@features/graph/gpu/camera", () => ({
    screenToWorld: (_c: unknown, _vp: unknown, sx: number, sy: number) => ({ x: sx, y: sy }),
    worldToScreen: (_c: unknown, _vp: unknown, wx: number, wy: number) => ({ x: wx, y: wy }),
    zoomAtCursor: (c: unknown) => c,
    fitBounds: () => ({ x: 0, y: 0, k: 1 }),
    panBy: (c: unknown) => c,
  }));
  vi.doMock("@features/graph/gpu/lod", () => ({ selectLabels: labelsSpy }));
  vi.doMock("@features/graph/gpu/renderer", () => ({
    GpuGraphRenderer: class {
      available = true;
      capability = { webgl2: true, maxTexture: 4096, budgetBytes: 0, renderer: "FakeGPU" };
      constructor(
        _canvas: HTMLCanvasElement,
        hooks?: {
          onContextLost?: () => void;
          onContextRestored?: () => void;
          onContextRestoreFailed?: () => void;
        },
      ) {
        rendererHooks = hooks ?? {};
      }
      setGraph() {}
      setLayout() {}
      setCamera() {}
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
        return renderSpy();
      }
      pick() {
        return -1;
      }
      syncPositions() {}
      destroy() {}
    },
  }));
  // Track the motion controller so the "still animating" gate can be driven.
  vi.doMock("@features/graph/gpu/motion", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/features/graph/gpu/motion")>();
    class IdleMotionController extends actual.MotionController {
      override settled(now: number): boolean {
        void now;
        return motionSettled;
      }
    }
    return { ...actual, MotionController: IdleMotionController };
  });

  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);

  const rect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 300,
    bottom: 150,
    width: 300,
    height: 150,
    toJSON: () => ({}),
  } as DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect);
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true });

  // jsdom has no real 2d canvas: hand the label overlay a stub context so
  // drawLabels reaches `selectLabels` (and fills text) instead of early-returning.
  labelFillText = vi.fn();
  const fakeCtx = {
    setTransform() {},
    clearRect() {},
    measureText: () => ({ width: 0 }),
    font: "",
    fillStyle: "",
    textBaseline: "",
    fillText: labelFillText,
  };
  getContextSpy = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);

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
  getContextSpy?.mockRestore();
  getContextSpy = null;
  expect(handleSpy.destroy).toHaveBeenCalledTimes(handleSpy.start.mock.calls.length);
});

describe("F-03 GPU graph idle render", () => {
  it("draws the first frame, then stops redrawing while settled and idle", async () => {
    // First frame: the dirty flag starts set, so it draws once.
    await flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(labelsSpy).toHaveBeenCalledTimes(1);

    // Several more idle frames: no interaction, layout settled, motion at rest.
    const rendersAfterWarmup = renderSpy.mock.calls.length;
    const labelsAfterWarmup = labelsSpy.mock.calls.length;
    await flushRaf();
    await flushRaf();
    await flushRaf();

    expect(renderSpy).toHaveBeenCalledTimes(rendersAfterWarmup);
    expect(labelsSpy).toHaveBeenCalledTimes(labelsAfterWarmup);
  });

  it("wakes the idle loop on a wheel zoom and redraws the frame and labels", async () => {
    await flushRaf();
    const rendersBefore = renderSpy.mock.calls.length;
    const labelsBefore = labelsSpy.mock.calls.length;

    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]');
    expect(canvas).not.toBeNull();
    await act(async () => {
      canvas!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
    });

    await flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(rendersBefore + 1);
    expect(labelsSpy).toHaveBeenCalledTimes(labelsBefore + 1);
  });

  it("wakes the idle loop on a pointer move over the canvas (hover highlight)", async () => {
    await flushRaf();
    const rendersBefore = renderSpy.mock.calls.length;
    const labelsBefore = labelsSpy.mock.calls.length;

    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]');
    expect(canvas).not.toBeNull();
    await act(async () => {
      canvas!.dispatchEvent(
        new PointerEvent("pointermove", { clientX: 20, clientY: 30, button: 0, bubbles: true }),
      );
    });

    await flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(rendersBefore + 1);
    expect(labelsSpy).toHaveBeenCalledTimes(labelsBefore + 1);
  });

  it("keeps rendering while the motion layer is still animating", async () => {
    motionSettled = false;
    await flushRaf();
    await flushRaf();
    // Every animated frame is submitted, not skipped like an idle frame.
    expect(renderSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("repaints after a WebGL context is restored", async () => {
    await flushRaf();
    const rendersBefore = renderSpy.mock.calls.length;
    const labelsBefore = labelsSpy.mock.calls.length;

    // The restored hook the view registered with its renderer fires the
    // repaint: the rebuilt GL object must be drawn on the next frame.
    await act(async () => {
      rendererHooks.onContextRestored?.();
    });

    await flushRaf();
    expect(renderSpy).toHaveBeenCalledTimes(rendersBefore + 1);
    expect(labelsSpy).toHaveBeenCalledTimes(labelsBefore + 1);
  });
});
