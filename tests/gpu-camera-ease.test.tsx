// @vitest-environment jsdom
/**
 * GPU graph camera fit easing (issue #354):
 * - motion enabled: the settle/programmatic fit eases over the fit duration
 *   (probe reports an active tween mid-flight), then lands on the target camera;
 * - `prefers-reduced-motion: reduce` snaps straight to the target, no tween.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { fitBounds as realFitBounds } from "@features/graph/gpu/camera";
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

const VIEWPORT = { width: 300, height: 200, dpr: 1 };
const BOUNDS = { minX: -80, minY: -40, maxX: 80, maxY: 40 };

let clock = 0;
let reduceMotion = false;
let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
const rafQueue = new Map<number, FrameRequestCallback>();
let rafId = 0;
const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;
const originalNow = performance.now;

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
    bounds: () => BOUNDS,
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

interface GpuSnap {
  camera: CameraState;
  cameraTweening: boolean;
  settled: boolean;
}

function probe(): GpuSnap {
  const g = globalThis as unknown as { __geodeGpuGraph?: () => GpuSnap };
  const snap = g.__geodeGpuGraph?.();
  if (!snap) throw new Error("GPU graph probe missing");
  return snap;
}

async function flushRaf(frames: number) {
  for (let i = 0; i < frames; i++) {
    const cbs = [...rafQueue.values()];
    rafQueue.clear();
    clock += 17;
    await act(async () => {
      for (const cb of cbs) cb(clock);
    });
  }
}

beforeEach(async () => {
  vi.resetModules();
  clock = 0;
  reduceMotion = false;
  rafQueue.clear();
  rafId = 0;
  localStorage.clear();

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({ query, matches: reduceMotion, addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ x: 0, y: 0, top: 0, left: 0, right: VIEWPORT.width, bottom: VIEWPORT.height, width: VIEWPORT.width, height: VIEWPORT.height, toJSON: () => ({}) }) as DOMRect,
  );
  vi.stubGlobal("performance", { ...performance, now: () => clock });

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => rafQueue.delete(id);

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@features/graph/gpu/model", () => ({ buildGpuGraph: () => GRAPH, countsOf: () => ({ nodes: 2, edges: 1 }), isNoteNodeId: () => true }));
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => ({
      mode: "main" as const,
      layout: stubLayout(),
      targets: { count: 2, x: new Float32Array(2), y: new Float32Array(2), version: 0 },
      start: vi.fn(), stop: vi.fn(), pin: vi.fn(), unpin: vi.fn(), wake: vi.fn(),
      setOptions: vi.fn(), reheat: vi.fn(),
      onTick: () => () => undefined, settled: () => true, destroy: vi.fn(),
    }),
  }));
  vi.doMock("@features/graph/gpu/picking", () => ({ createPickIndex: () => ({ count: 2, pickAt: () => -1, boxSelect: () => [], radiusOf: () => 4 }) }));
  vi.doMock("@features/graph/gpu/camera", async () => {
    const actual = await vi.importActual<typeof import("@features/graph/gpu/camera")>("@features/graph/gpu/camera");
    return { ...actual, fitBounds: actual.fitBounds };
  });
  vi.doMock("@features/graph/gpu/lod", () => ({ selectLabels: () => [] }));
  vi.doMock("@features/graph/gpu/renderer", () => ({
    GpuGraphRenderer: class {
      available = true;
      capability = { webgl2: true, maxTexture: 4096, budgetBytes: 0, renderer: "FakeGPU" };
      setGraph() {} setLayout() {} setCamera() {} setSelection() {} setPalette() {}
      setBlockLayout() {} setMotion() {} setVisibleBlocks() {} setVisibleEdgeBlocks() {}
      setNodeScale() {} setLinkThickness() {} setArrows() {} rewind() {} pinDisplay() {}
      resize() {}
      render() { return { nodes: 2, edges: 1, drawCalls: 0, frameMs: 0, gpu: "fake" }; }
      pick() { return -1; } syncPositions() {} destroy() {}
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
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
  vi.unstubAllGlobals();
  performance.now = originalNow;
});

const target = () => realFitBounds(BOUNDS, VIEWPORT, 40);

describe("GPU camera fit easing", () => {
  it("eases into the fitted camera when motion is enabled", async () => {
    await flushRaf(1);
    // Mid or after the settle fit: the probe reports the fit target.
    const snap = probe();
    expect(snap.cameraTweening).toBe(true);

    // Advance well past the 400ms fit duration; the tween lands on target.
    await flushRaf(30);
    const done = probe();
    expect(done.cameraTweening).toBe(false);
    expect(done.camera.k).toBeCloseTo(target().k, 6);
    expect(done.camera.x).toBeCloseTo(target().x, 6);
    expect(done.camera.y).toBeCloseTo(target().y, 6);
  });

  it("snaps to the fitted camera under reduced motion", async () => {
    reduceMotion = true;
    // Re-mount so the reduced-motion flag is read on first frame.
    await act(async () => { root.unmount(); });
    const react = await import("react");
    root = (await import("react-dom/client")).createRoot(host);
    const { GpuGraphView } = await import("@features/graph/gpu/GpuGraphView");
    await act(async () => { root.render(react.createElement(GpuGraphView)); });
    await flushRaf(1);

    const snap = probe();
    expect(snap.cameraTweening).toBe(false);
    expect(snap.camera.k).toBeCloseTo(target().k, 6);
  });
});
