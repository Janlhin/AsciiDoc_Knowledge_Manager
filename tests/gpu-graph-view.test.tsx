// @vitest-environment jsdom
/**
 * T-063 (C): GPU graph view degradation shell test.
 *
 * The kernel/renderer modules are stubbed here; what this covers is the React
 * shell's contract: when the renderer reports itself unavailable, a visible
 * banner appears, the same tab falls back to the plain GraphView, the root
 * carries the E2E data attributes, and mount/unmount leaves no rAF timer
 * behind. Real WebGL probing lives in the renderer's own test (agent B).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

function makeStore<T>(value: T) {
  return {
    get: () => value,
    set: () => undefined,
    subscribe: () => () => undefined,
  };
}

const rendererSpy = { ctor: vi.fn(), destroy: vi.fn() };
const nodeScaleSpy: number[] = [];
const layoutSpy = { create: vi.fn() };
const handleSpy = { destroy: vi.fn(), start: vi.fn(), stop: vi.fn(), pin: vi.fn(), unpin: vi.fn() };
const cameraSpy = { fitBounds: vi.fn() };

type ViewportCall = { w: number; h: number; dpr: number };
let rendererAvailable = false;
let handleSettled = true;
let rendererInstances: Array<{ resize: ViewportCall[] }> = [];
let lastRendererCallbacks: {
  onContextLost?: () => void;
  onContextRestored?: () => void;
} = {};
let GpuGraphViewComponent: typeof import("../src/features/graph/gpu/GpuGraphView").GpuGraphView;
let createRootFn: typeof import("react-dom/client").createRoot;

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
    // AsyncLayoutHandle contract (layout-api.ts): every real handle exposes
    // stable `targets`; the motion layer reads them on settle.
    targets: { count: 0, x: new Float32Array(0), y: new Float32Array(0), version: 0 },
    start: handleSpy.start,
    stop: handleSpy.stop,
    pin: handleSpy.pin,
    unpin: handleSpy.unpin,
    onTick: () => () => undefined,
    settled: () => handleSettled,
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
let pendingRaf = new Set<number>();
let rafCallbacks = new Map<number, FrameRequestCallback>();
let rafCounter = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;

beforeEach(async () => {
  vi.resetModules();
  rendererSpy.ctor.mockClear();
  rendererSpy.destroy.mockClear();
  nodeScaleSpy.length = 0;
  layoutSpy.create.mockClear();
  rendererAvailable = false;
  rendererInstances = [];
  lastRendererCallbacks = {};
  handleSpy.destroy.mockClear();
  handleSpy.start.mockClear();
  handleSpy.stop.mockClear();
  handleSpy.pin.mockClear();
  handleSpy.unpin.mockClear();
  cameraSpy.fitBounds.mockClear();
  cameraSpy.fitBounds.mockImplementation(() => ({ x: 0, y: 0, k: 1 }));
  handleSettled = true;
  pendingRaf = new Set<number>();  rafCallbacks = new Map<number, FrameRequestCallback>();

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafCounter;
    pendingRaf.add(id);
    rafCallbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    pendingRaf.delete(id);
    rafCallbacks.delete(id);
  };

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({
    GraphView: () => createElement("div", { "data-testid": "fallback-graph-view" }),
  }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => {
      layoutSpy.create();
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
      available = rendererAvailable;
      capability = rendererAvailable
        ? { webgl2: true, maxTexture: 4096, budgetBytes: 1 << 20, reason: null }
        : { webgl2: false, maxTexture: 0, budgetBytes: 0, reason: "no-webgl2" as const };
      private rec: { resize: ViewportCall[] };
      constructor(
        canvas: HTMLCanvasElement,
        callbacks?: { onContextLost?: () => void; onContextRestored?: () => void },
      ) {
        rendererSpy.ctor(canvas);
        this.rec = { resize: [] };
        rendererInstances.push(this.rec);
        if (callbacks) lastRendererCallbacks = callbacks;
      }
      setGraph() {}
      setLayout() {}
      setCamera() {}
      setSelection() {}
      setPalette() {}
      setNodeScale(scale: number) {
        nodeScaleSpy.push(scale);
      }
      resize(w: number, h: number, dpr: number) {
        this.rec.resize.push({ w, h, dpr });
      }
      render() {
        return { nodes: 0, edges: 0, drawCalls: 0, frameMs: 0, gpu: "fake" };
      }
      pick() {
        return -1;
      }
      syncPositions() {}
      destroy() {
        rendererSpy.destroy();
      }
    },
  }));

  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  createRootFn = createRoot;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);

  const { GpuGraphView } = await import("@features/graph/gpu/GpuGraphView");
  GpuGraphViewComponent = GpuGraphView;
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
  expect(pendingRaf.size).toBe(0);
  // every started layout handle is destroyed: no timer / worker leaks after unmount
  expect(handleSpy.destroy).toHaveBeenCalledTimes(handleSpy.start.mock.calls.length);
});

/** Remount with an available renderer and a 300x150 / DPR 1 panel. */
async function remountWithRenderer() {
  rendererAvailable = true;
  rendererInstances = [];
  rendererSpy.ctor.mockClear();
  rendererSpy.destroy.mockClear();
  lastRendererCallbacks = {};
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
  await act(async () => {
    root.unmount();
  });
  root = createRootFn(host);
  await act(async () => {
    root.render(createElement(GpuGraphViewComponent));
  });
}

/** Execute the currently queued rAF callbacks (the view re-queues one per frame). */
async function flushRaf() {
  const callbacks = [...rafCallbacks.values()];
  rafCallbacks.clear();
  pendingRaf.clear();
  await act(async () => {
    for (const cb of callbacks) cb(performance.now());
  });
}

describe("gpu-graph settle autofit", () => {
  it("bbox-fits once when the async layout settles", async () => {
    await remountWithRenderer();
    expect(cameraSpy.fitBounds).not.toHaveBeenCalled();
    await flushRaf();
    expect(cameraSpy.fitBounds).toHaveBeenCalledTimes(1);
    expect(handleSpy.stop).toHaveBeenCalledTimes(1);
    await flushRaf();
    expect(cameraSpy.fitBounds).toHaveBeenCalledTimes(1);
  });

  it("keeps the user viewport if the user interacted before settle", async () => {
    handleSettled = false;
    await remountWithRenderer();
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]');
    expect(canvas).not.toBeNull();
    await act(async () => {
      canvas!.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
      );
    });
    handleSettled = true;
    await flushRaf();
    expect(cameraSpy.fitBounds).not.toHaveBeenCalled();
    expect(handleSpy.stop).toHaveBeenCalledTimes(1);
  });
});

describe("gpu-graph viewport initialization", () => {
  it("seeds a fresh renderer with the measured 300x150 DPR-1 panel on first mount", async () => {
    await remountWithRenderer();
    expect(rendererInstances).toHaveLength(1);
    expect(rendererInstances[0].resize).toContainEqual({ w: 300, h: 150, dpr: 1 });
    expect(
      rendererInstances[0].resize.every((c) => c.w === 300 && c.h === 150 && c.dpr === 1),
    ).toBe(true);
  });

  it("recovers a lost context in place, without tearing the renderer down", async () => {
    await remountWithRenderer();
    expect(rendererInstances).toHaveLength(1);

    await act(async () => {
      lastRendererCallbacks.onContextLost?.();
    });
    // No banner and no 2D fallback: the view says it is reconnecting.
    expect(host.querySelector('[data-testid="gpu-fallback-banner"]')).toBeNull();
    expect(host.querySelector('[data-testid="fallback-graph-view"]')).toBeNull();
    expect(host.querySelector("[data-gpu-graph-view]")?.getAttribute("data-gpu-graph-view")).toBe(
      "recovering",
    );

    await act(async () => {
      lastRendererCallbacks.onContextRestored?.();
    });
    expect(host.querySelector("[data-gpu-graph-view]")?.getAttribute("data-gpu-graph-view")).toBe(
      "ready",
    );
    // Same renderer, same layout: the recovery repainted, it did not restart.
    expect(rendererInstances).toHaveLength(1);
    expect(rendererSpy.destroy).not.toHaveBeenCalled();
  });

  it("rebuilds the renderer after a failed recovery and keeps the panel size", async () => {
    await remountWithRenderer();
    await act(async () => {
      lastRendererCallbacks.onContextRestoreFailed?.();
    });
    expect(rendererInstances).toHaveLength(2);
    expect(rendererInstances[1].resize).toContainEqual({ w: 300, h: 150, dpr: 1 });
    expect(
      rendererInstances[1].resize.every((c) => c.w === 300 && c.h === 150 && c.dpr === 1),
    ).toBe(true);
  });

  it("falls back to the manual button only after three consecutive failures", async () => {
    await remountWithRenderer();
    await act(async () => {
      lastRendererCallbacks.onContextRestoreFailed?.();
    });
    expect(host.querySelector('[data-testid="gpu-fallback-banner"]')).toBeNull();

    await act(async () => {
      lastRendererCallbacks.onContextRestoreFailed?.();
    });
    expect(host.querySelector('[data-testid="gpu-fallback-banner"]')).toBeNull();

    await act(async () => {
      lastRendererCallbacks.onContextRestoreFailed?.();
    });
    expect(host.querySelector('[data-testid="gpu-fallback-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="gpu-retry"]')).not.toBeNull();
    expect(host.querySelector("[data-gpu-graph-view]")?.getAttribute("data-gpu-graph-view")).toBe(
      "fallback",
    );
  });

  it("starts a fresh failure count once a recovery succeeds", async () => {
    await remountWithRenderer();
    await act(async () => {
      lastRendererCallbacks.onContextRestoreFailed?.();
      lastRendererCallbacks.onContextRestoreFailed?.();
    });
    await act(async () => {
      lastRendererCallbacks.onContextRestored?.();
    });
    await act(async () => {
      lastRendererCallbacks.onContextRestoreFailed?.();
      lastRendererCallbacks.onContextRestoreFailed?.();
    });
    expect(host.querySelector('[data-testid="gpu-fallback-banner"]')).toBeNull();
  });
});

describe("gpu-graph view degradation", () => {
  it("shows the fallback banner and renders the plain GraphView in the same tab", () => {
    const rootEl = host.querySelector('[data-gpu-graph-view="fallback"]');
    expect(rootEl).not.toBeNull();
    expect(host.querySelector('[data-testid="gpu-fallback-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="fallback-graph-view"]')).not.toBeNull();
  });

  it("exposes the node count data attribute for E2E assertions", () => {
    const rootEl = host.querySelector("[data-gpu-graph-nodes]");
    expect(rootEl?.getAttribute("data-gpu-graph-nodes")).toBe("0");
  });

  it("creates the renderer once and destroys it on the way out", () => {
    expect(rendererSpy.ctor).toHaveBeenCalledTimes(1);
    expect(rendererSpy.destroy).toHaveBeenCalledTimes(1);
  });

  it("starts the async layout handle on mount", () => {
    expect(handleSpy.start).toHaveBeenCalled();
  });

  it("does not attach the bench hook when gpu-bench=1 is absent", () => {
    expect(window.__adkmGpuBench).toBeUndefined();
  });
});

describe("gpu-graph node size slider", () => {
  /** Drive a range input the way React's synthetic change handler expects. */
  async function setRange(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  /** Open the gear settings panel where the display sliders live. */
  async function openSettings() {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-settings"]')!.click();
    });
  }

  it("renders the slider with the shared range and the current value", async () => {
    localStorage.clear();
    await remountWithRenderer();
    await openSettings();
    const input = host.querySelector<HTMLInputElement>('[data-testid="gpu-node-size"]');
    expect(input).not.toBeNull();
    expect(input!.min).toBe("0.5");
    expect(input!.max).toBe("3");
    expect(input!.step).toBe("0.1");
    expect(input!.value).toBe("1");
    expect(input!.style.getPropertyValue("--slider-fill")).toBe("20");
    expect(host.querySelector('[data-testid="gpu-node-size-value"]')?.textContent).toBe("1.0");
  });

  it("persists through the existing prefs channel and pushes the scale to the renderer", async () => {
    localStorage.clear();
    await remountWithRenderer();
    await openSettings();
    await flushRaf();

    const input = host.querySelector<HTMLInputElement>('[data-testid="gpu-node-size"]')!;
    await setRange(input, "2");
    await flushRaf();

    const { loadPrefs } = await import("../src/features/graph/graphPrefs.ts");
    expect(loadPrefs().display.nodeSize).toBe(2);
    expect(input.style.getPropertyValue("--slider-fill")).toBe("60");
    expect(host.querySelector('[data-testid="gpu-node-size-value"]')?.textContent).toBe("2.0");
    expect(nodeScaleSpy).toContain(2);
  });

  it("does not tear the layout down when only the display size changes", async () => {
    localStorage.clear();
    await remountWithRenderer();
    await openSettings();
    await flushRaf();
    const layoutsBefore = layoutSpy.create.mock.calls.length;

    const input = host.querySelector<HTMLInputElement>('[data-testid="gpu-node-size"]')!;
    await setRange(input, "1.6");
    await flushRaf();

    expect(layoutSpy.create.mock.calls.length).toBe(layoutsBefore);
  });

  it("keeps the value across a remount, the way a persisted pref does", async () => {
    localStorage.clear();
    await remountWithRenderer();
    await openSettings();
    const input = host.querySelector<HTMLInputElement>('[data-testid="gpu-node-size"]')!;
    await setRange(input, "2.4");

    await act(async () => {
      root.unmount();
    });
    root = createRootFn(host);
    await act(async () => {
      root.render(createElement(GpuGraphViewComponent));
    });
    await openSettings();

    const again = host.querySelector<HTMLInputElement>('[data-testid="gpu-node-size"]');
    expect(again?.value).toBe("2.4");
  });
});
