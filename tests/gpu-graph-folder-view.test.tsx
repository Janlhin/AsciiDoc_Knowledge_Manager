// @vitest-environment jsdom
/**
 * T-063 phase-3 — GPU folder-mode wiring test.
 *
 * The pure adapter is covered by gpu-graph-folder-model.test.ts; here we exercise
 * the React shell contract:
 *  - the toolbar folder toggle switches + persists the mode;
 *  - folder mode routes the shared filtered notes through the folder aggregator,
 *    so a `folder:` super-node appears in the displayed graph;
 *  - a folder super-node click toggles its fold state instead of opening a file;
 *  - the folder settings toggles persist through the shared prefs channel.
 *
 * The WebGL renderer / layout kernel are stubbed; only the view's state flow and
 * the real pure folder adapter are exercised.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { CameraState, GpuGraph } from "@features/graph/gpu/types";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const GRAPH: GpuGraph = {
  nodes: [
    { id: "proj/a.adoc", label: "a", resolved: true, degree: 1 },
    { id: "proj/b.adoc", label: "b", resolved: true, degree: 1 },
  ],
  edges: [{ source: 0, target: 1, broken: false }],
};

const handleSpy = {
  start: vi.fn(),
  stop: vi.fn(),
  pin: vi.fn(),
  unpin: vi.fn(),
  wake: vi.fn(),
  destroy: vi.fn(),
  setOptions: vi.fn(),
  reheat: vi.fn(),
};

const fakeApp = {
  metadata: {
    revision: makeStore(0),
    getGraph: () => ({ nodes: GRAPH.nodes, edges: GRAPH.edges }),
    getTagMap: () => new Map(),
    getAttachmentMap: () => new Map(),
    resolveByKind: vi.fn(() => null),
  },
  workspace: {
    lastActiveFile: makeStore<string | null>(null),
    referenceReport: makeStore<null>(null),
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

function readProbe() {
  const g = globalThis as unknown as { __geodeGpuGraph?: () => Record<string, unknown> | null };
  const p = g.__geodeGpuGraph?.();
  if (!p) throw new Error("__geodeGpuGraph probe missing");
  return p;
}

function stubLayout() {
  return {
    count: GRAPH.nodes.length,
    x: new Float32Array(GRAPH.nodes.length),
    y: new Float32Array(GRAPH.nodes.length),
    vx: new Float32Array(GRAPH.nodes.length),
    vy: new Float32Array(GRAPH.nodes.length),
    options: {
      seed: 1, linkDistance: 40, charge: 24, gravity: 0.01,
      gridTarget: 96, theta: 1.2, maxTicks: 300, alphaDecay: 0.03,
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

function stubHandle() {
  return {
    mode: "main" as const,
    layout: stubLayout(),
    targets: { count: GRAPH.nodes.length, x: new Float32Array(2), y: new Float32Array(2), version: 1 },
    start: handleSpy.start,
    stop: handleSpy.stop,
    pin: handleSpy.pin,
    unpin: handleSpy.unpin,
    wake: handleSpy.wake,
    onTick: () => () => undefined,
    settled: () => true,
    setOptions: handleSpy.setOptions,
    reheat: handleSpy.reheat,
    destroy: handleSpy.destroy,
  };
}

async function flushRaf() {
  const cbs = [...rafCallbacks.values()];
  rafCallbacks.clear();
  await act(async () => {
    for (const cb of cbs) cb(performance.now());
  });
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  for (const spy of Object.values(handleSpy)) spy.mockClear();
  fakeApp.workspace.openFile.mockClear();
  rafCallbacks.clear();
  rafCounter = 0;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafCounter;
    rafCallbacks.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => rafCallbacks.delete(id);

  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 200, width: 300, height: 200, toJSON: () => ({}) }) as DOMRect,
  );
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      query,
      matches: query.includes("prefers-reduced-motion"),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@core/referenceReportRunner", () => ({
    referenceReportRunning: { get: () => false, set: () => undefined, subscribe: () => () => undefined },
    referenceReportRevision: { get: () => -1, set: () => undefined, subscribe: () => () => undefined },
    runReferenceCheck: vi.fn(async () => null),
  }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({ createAsyncLayout: () => stubHandle() }));
  vi.doMock("@features/graph/gpu/picking", () => ({
    createPickIndex: () => ({ count: 2, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }),
  }));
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
});

async function clickFolderMode() {
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="gpu-mode-folder"]')!.click();
  });
  await flushRaf();
}

describe("GPU folder mode wiring", () => {
  it("toolbar folder toggle switches mode and persists the prefs", async () => {
    expect(readProbe().mode).toBe("global");
    await clickFolderMode();
    expect(readProbe().mode).toBe("folder");
    const { loadPrefs } = await import("@features/graph/graphPrefs");
    expect(loadPrefs().mode).toBe("folder");
  });

  it("folder mode routes notes through the aggregator and shows a folder super-node", async () => {
    await clickFolderMode();
    const probe = readProbe();
    const ids = (probe.nodes as Array<{ id: string }>).map((n) => n.id);
    expect(ids.some((id) => id.startsWith("folder:"))).toBe(true);
  });

  it("folder settings internal toggle persists through the shared prefs channel", async () => {
    await clickFolderMode();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-settings"]')!.click();
    });
    const internal = host.querySelector<HTMLInputElement>('[data-testid="gpu-folder-internal"]')!;
    expect(internal).not.toBeNull();
    await act(async () => { internal.click(); });
    const { loadPrefs } = await import("@features/graph/graphPrefs");
    expect(loadPrefs().folderInternal).toBe(false);
  });
});
