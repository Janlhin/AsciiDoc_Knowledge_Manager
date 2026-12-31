// @vitest-environment jsdom
/**
 * Issue #391 — toolbar search filtering must preserve folder edge metadata.
 *
 * `displayGraph` rebuilds edge objects when the toolbar search query narrows the
 * visible nodes. Those rebuilt edges must keep every phase-3 `GpuEdge` field so
 * aggregation width, three-state styling, internal loop marks and arrows survive
 * filtering.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { CameraState, GpuEdge, GpuGraph } from "@features/graph/gpu/types";

const RAW_GRAPH = {
  nodes: [
    { id: "proj/a.adoc", label: "a", resolved: true, degree: 1 },
    { id: "proj/b.adoc", label: "b", resolved: true, degree: 1 },
  ],
  edges: [{ source: "proj/a.adoc", target: "proj/b.adoc", kind: undefined }],
};

const FOLDER_EDGE: GpuEdge = {
  source: 1,
  target: 2,
  broken: true,
  edgeKind: "folder",
  count: 7,
  status: "broken",
  internal: true,
  arrowDir: 0,
};

const FOLDER_GRAPH: GpuGraph = {
  nodes: [
    { id: "other/x.adoc", label: "zzz-other", resolved: true, degree: 1 },
    { id: "folder:proj", label: "proj", resolved: true, degree: 1, folderId: "proj" },
    { id: "folder:proj/sub", label: "proj/sub", resolved: true, degree: 1, folderId: "proj/sub" },
  ],
  edges: [FOLDER_EDGE],
};

const setGraphCalls: GpuGraph[] = [];

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const fakeApp = {
  metadata: {
    revision: makeStore(0),
    getGraph: () => RAW_GRAPH,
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

function stubHandle() {
  const count = FOLDER_GRAPH.nodes.length;
  return {
    mode: "main" as const,
    layout: {
      count,
      x: new Float32Array(count),
      y: new Float32Array(count),
      vx: new Float32Array(count),
      vy: new Float32Array(count),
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
    },
    targets: { count, x: new Float32Array(count), y: new Float32Array(count), version: 1 },
    start: vi.fn(),
    stop: vi.fn(),
    pin: vi.fn(),
    unpin: vi.fn(),
    wake: vi.fn(),
    onTick: () => () => undefined,
    settled: () => true,
    setOptions: vi.fn(),
    reheat: vi.fn(),
    destroy: vi.fn(),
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
  setGraphCalls.length = 0;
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
  vi.doMock("@features/graph/gpu/folderModel", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@features/graph/gpu/folderModel")>()),
    buildGpuFolderGraph: () => ({
      graph: FOLDER_GRAPH,
      folderNodeIndex: new Map(),
      docIds: new Set(),
    }),
  }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({ createAsyncLayout: () => stubHandle() }));
  vi.doMock("@features/graph/gpu/picking", () => ({
    createPickIndex: () => ({ count: 3, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }),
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
      setGraph(g: GpuGraph) { setGraphCalls.push(g); }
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
      render() { return { nodes: 3, edges: 1, drawCalls: 0, frameMs: 0, gpu: "fake" }; }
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

async function setSearch(value: string) {
  const input = host.querySelector<HTMLInputElement>('[data-testid="gpu-search"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flushRaf();
}

describe("GPU toolbar search filter edge metadata", () => {
  it("preserves phase-3 folder edge fields after search-based node remap", async () => {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="gpu-mode-folder"]')!.click();
    });
    await flushRaf();
    expect(setGraphCalls.at(-1)?.edges[0]).toEqual(FOLDER_EDGE);

    await setSearch("proj");

    const filtered = setGraphCalls.at(-1);
    expect(filtered?.nodes.map((n) => n.id)).toEqual(["folder:proj", "folder:proj/sub"]);
    expect(filtered?.edges).toEqual([
      { ...FOLDER_EDGE, source: 0, target: 1 },
    ]);
  });
});
