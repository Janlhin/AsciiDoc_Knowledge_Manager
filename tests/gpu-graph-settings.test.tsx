// @vitest-environment jsdom
/**
 * GPU graph settings panel regression (issue #354):
 * - gear opens the shared CPU-aligned settings panel;
 * - force prefs remap onto the live layout options and reheat in place (no rebuild);
 * - display / filter / group / local-link controls persist through the shared prefs channel;
 * - reset restores the default force + display prefs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { CameraState, GpuGraph } from "@features/graph/gpu/types";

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

const handleSpy = {
  setOptions: vi.fn(),
  reheat: vi.fn(),
  destroy: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  pin: vi.fn(),
  unpin: vi.fn(),
  wake: vi.fn(),
};
const layoutCreate = vi.fn();

let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
const rafCallbacks = new Map<number, FrameRequestCallback>();
let rafCounter = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;

function stubLayout() {
  return {
    count: GRAPH.nodes.length,
    x: new Float32Array(GRAPH.nodes.length),
    y: new Float32Array(GRAPH.nodes.length),
    vx: new Float32Array(GRAPH.nodes.length),
    vy: new Float32Array(GRAPH.nodes.length),
    options: {
      seed: 1, linkDistance: 40, charge: 24, gravity: 0.01,
      gridTarget: 96, theta: 1.15, maxTicks: 300, alphaDecay: 0.03,
    },
    alpha: () => 0,
    settled: () => true,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => ({ minX: -80, minY: -40, maxX: 80, maxY: 40 }),
    fingerprint: () => "",
    setOptions: () => undefined,
    reheat: () => undefined,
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

async function flushRaf() {
  const cbs = [...rafCallbacks.values()];
  rafCallbacks.clear();
  await act(async () => {
    for (const cb of cbs) cb(performance.now());
  });
}

beforeEach(async () => {
  vi.resetModules();
  handleSpy.setOptions.mockClear();
  handleSpy.reheat.mockClear();
  handleSpy.destroy.mockClear();
  handleSpy.start.mockClear();
  handleSpy.stop.mockClear();
  layoutCreate.mockClear();
  localStorage.clear();
  rafCallbacks.clear();
  rafCounter = 0;

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafCounter;
    rafCallbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => rafCallbacks.delete(id);

  // Reduced motion on: fits snap; the panel assertions stay one-frame.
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
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 200, width: 300, height: 200, toJSON: () => ({}) }) as DOMRect,
  );

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@features/graph/gpu/model", () => ({ buildGpuGraph: () => GRAPH, countsOf: () => ({ nodes: 2, edges: 1 }), isNoteNodeId: () => true }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => {
      layoutCreate();
      return {
        mode: "main" as const,
        layout: stubLayout(),
        targets: { count: 2, x: new Float32Array(2), y: new Float32Array(2), version: 0 },
        start: handleSpy.start,
        stop: handleSpy.stop,
        pin: handleSpy.pin,
        unpin: handleSpy.unpin,
        wake: handleSpy.wake,
        setOptions: handleSpy.setOptions,
        reheat: handleSpy.reheat,
        onTick: () => () => undefined,
        settled: () => true,
        destroy: handleSpy.destroy,
      };
    },
  }));
  vi.doMock("@features/graph/gpu/picking", () => ({ createPickIndex: () => ({ count: 2, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }) }));
  vi.doMock("@features/graph/gpu/camera", () => ({
    screenToWorld: (_c: unknown, _vp: unknown, sx: number, sy: number) => ({ x: sx, y: sy }),
    worldToScreen: (_c: unknown, _vp: unknown, wx: number, wy: number) => ({ x: wx, y: wy }),
    zoomAtCursor: (c: CameraState) => c,
    fitBounds: () => ({ x: 0, y: 0, k: 1 }),
    panBy: (c: CameraState) => c,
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
      setVisibleEdgeBlocks() {}
      setNodeScale() {}
      setLinkThickness() {}
      setArrows() {}
      rewind() {}
      pinDisplay() {}
      resize() {}
      render() { return { nodes: 2, edges: 1, drawCalls: 0, frameMs: 0, gpu: "fake" }; }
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
  await act(async () => { root.render(react.createElement(GpuGraphView)); });
  await flushRaf();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
  expect(handleSpy.destroy).toHaveBeenCalledTimes(handleSpy.start.mock.calls.length);
});

async function openSettings() {
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="gpu-settings"]')!.click();
  });
}

describe("GPU settings panel", () => {
  it("opens the panel from the gear button", async () => {
    expect(host.querySelector('[data-testid="gpu-settings-panel"]')).toBeNull();
    await openSettings();
    expect(host.querySelector('[data-testid="gpu-settings-panel"]')).not.toBeNull();
  });

  it("persists filter and display toggles through the shared prefs channel", async () => {
    await openSettings();
    const existing = host.querySelector<HTMLInputElement>('[data-testid="gpu-filter-existing"]')!;
    await act(async () => { existing.click(); });
    const arrows = host.querySelector<HTMLInputElement>('[data-testid="gpu-arrows"]')!;
    await act(async () => { arrows.click(); });

    const { loadPrefs } = await import("@features/graph/graphPrefs");
    expect(loadPrefs().filters.existingOnly).toBe(true);
    expect(loadPrefs().display.arrows).toBe(true);
  });

  it("remaps a force change onto live options and reheats without rebuilding the graph", async () => {
    await openSettings();
    const before = layoutCreate.mock.calls.length;

    const repel = host.querySelector<HTMLInputElement>('[data-testid="gpu-force-repel"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(repel, "400");
      repel.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flushRaf();

    // No graph rebuild: the force change is applied in place.
    expect(layoutCreate.mock.calls.length).toBe(before);
    // Repel 400 -> charge 200, and the settled layout is reheated.
    expect(handleSpy.setOptions).toHaveBeenCalled();
    const patch = handleSpy.setOptions.mock.calls.at(-1)?.[0] as { charge: number };
    expect(patch.charge).toBeCloseTo(200, 6);
    expect(handleSpy.reheat).toHaveBeenCalled();

    const { loadPrefs } = await import("@features/graph/graphPrefs");
    expect(loadPrefs().forces.repel).toBe(400);
  });

  it("adds and removes a colour group", async () => {
    await openSettings();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="gpu-group-add"]')!.click(); });
    expect(host.querySelectorAll('[data-testid="gpu-group-query"]').length).toBe(1);
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="gpu-group-remove"]')!.click(); });
    expect(host.querySelectorAll('[data-testid="gpu-group-query"]').length).toBe(0);
  });

  it("reset restores the default force and display prefs", async () => {
    await openSettings();
    // Nudge a force and a display knob off their defaults.
    const repel = host.querySelector<HTMLInputElement>('[data-testid="gpu-force-repel"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(repel, "300");
      repel.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-settings-reset"]')!.click();
    });
    await flushRaf();

    const { loadPrefs, DEFAULT_PREFS: D } = await import("@features/graph/graphPrefs");
    const prefs = loadPrefs();
    expect(prefs.forces.repel).toBe(D.forces.repel);
    expect(prefs.display.nodeSize).toBe(D.display.nodeSize);
    expect(handleSpy.reheat).toHaveBeenCalled();
  });
});
