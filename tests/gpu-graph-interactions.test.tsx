// @vitest-environment jsdom
/**
 * GPU graph view pointer interactions.
 *
 * Covers the real event → pick → camera path (real camera math and CPU pick
 * fallback; only the WebGL renderer is stubbed):
 *  - clicking a node at its projected screen position opens its note;
 *  - clicking empty canvas opens nothing and starts a pan;
 *  - dragging a node pins it to the pointer (wake + pin/unpin) without opening
 *    the note, and the renderer receives the pinned display position so the
 *    shared node/edge position buffers stay attached;
 *  - dragging empty canvas pans the camera instead of moving nodes;
 *  - double-click fits the view back onto the graph bounds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import {
  fitBounds as realFitBounds,
  screenToWorld as realScreenToWorld,
  worldToScreen as realWorldToScreen,
} from "@features/graph/gpu/camera";
import type { CameraState, GpuGraph } from "@features/graph/gpu/types";

function makeStore<T>(value: T) {
  return { get: () => value, set: () => undefined, subscribe: () => () => undefined };
}

const GRAPH: GpuGraph = {
  nodes: [
    { id: "a.adoc", label: "a", resolved: true, degree: 1 },
    { id: "b.adoc", label: "b", resolved: true, degree: 2 },
    { id: "c.adoc", label: "c", resolved: true, degree: 1 },
  ],
  edges: [
    { source: 0, target: 1, broken: false },
    { source: 1, target: 2, broken: false },
  ],
};
const X = new Float32Array([100, -80, 20]);
const Y = new Float32Array([40, 30, -120]);
const BOUNDS = { minX: -80, minY: -120, maxX: 100, maxY: 40 };
const VIEWPORT = { width: 900, height: 600, dpr: 1 };

const handleSpy = {
  start: vi.fn(),
  stop: vi.fn(),
  pin: vi.fn(),
  unpin: vi.fn(),
  wake: vi.fn(),
  destroy: vi.fn(),
};
const pinDisplayCalls: Array<{ index: number; x: number; y: number }> = [];
let lastCamera: CameraState = { x: 0, y: 0, k: 1 };
let gpuPickResult = -1;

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

type Probe = {
  camera: CameraState;
  size: { width: number; height: number };
  nodes: Array<{ id: string; degree: number; x: number; y: number }>;
  settled: boolean;
  interacted: boolean;
};

function readProbe(): Probe {
  const g = globalThis as unknown as { __geodeGpuGraph?: () => Probe | null };
  const p = g.__geodeGpuGraph?.();
  if (!p) throw new Error("__geodeGpuGraph probe missing");
  return p;
}

function stubLayout() {
  return {
    count: GRAPH.nodes.length,
    x: X,
    y: Y,
    vx: new Float32Array(GRAPH.nodes.length),
    vy: new Float32Array(GRAPH.nodes.length),
    options: {
      seed: 1,
      linkDistance: 40,
      charge: 24,
      gravity: 0.01,
      gridTarget: 96,
      theta: 1.2,
      maxTicks: 300,
      alphaDecay: 0.03,
    },
    alpha: () => 0,
    settled: () => true,
    step: () => undefined,
    stepUntil: () => undefined,
    bounds: () => BOUNDS,
    fingerprint: () => "",
  };
}

function stubHandle() {
  return {
    mode: "main" as const,
    layout: stubLayout(),
    targets: {
      count: GRAPH.nodes.length,
      x: X,
      y: Y,
      version: 1,
    },
    start: handleSpy.start,
    stop: handleSpy.stop,
    pin: handleSpy.pin,
    unpin: handleSpy.unpin,
    wake: handleSpy.wake,
    onTick: () => () => undefined,
    settled: () => true,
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

function pointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
  extra: MouseEventInit = {},
): MouseEvent {
  return new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
    ...extra,
  });
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  gpuPickResult = -1;
  lastCamera = { x: 0, y: 0, k: 1 };
  pinDisplayCalls.length = 0;
  for (const spy of Object.values(handleSpy)) spy.mockClear();
  fakeApp.workspace.openFile.mockClear();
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
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: VIEWPORT.width,
        bottom: VIEWPORT.height,
        width: VIEWPORT.width,
        height: VIEWPORT.height,
        toJSON: () => ({}),
      }) as DOMRect,
  );
  // Reduced motion makes the motion layer land directly on targets; positions
  // then equal the stub layout arrays immediately, keeping screen coordinates
  // deterministic without timer waits.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      media: query,
      matches: query.includes("prefers-reduced-motion"),
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => true,
    }),
  });

  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));
  vi.doMock("@features/graph/GraphView", () => ({ GraphView: () => null }));
  vi.doMock("@features/graph/gpu/model", async () => {
    const actual = await vi.importActual<typeof import("../src/features/graph/gpu/model")>(
      "../src/features/graph/gpu/model",
    );
    return { ...actual, buildGpuGraph: () => GRAPH };
  });
  vi.doMock("@features/graph/gpu/layout-client", () => ({
    createAsyncLayout: () => stubHandle(),
  }));
  vi.doMock("@features/graph/gpu/lod", () => ({ selectLabels: () => [] }));
  vi.doMock("@features/graph/gpu/renderer", () => ({
    GpuGraphRenderer: class {
      available = true;
      capability = { webgl2: true, maxTexture: 4096, budgetBytes: 0, renderer: "FakeGPU" };
      setGraph() {}
      setLayout() {}
      setCamera(c: CameraState) {
        lastCamera = { ...c };
      }
      setSelection() {}
      setPalette() {}
      setBlockLayout() {}
      setMotion() {}
      setVisibleBlocks() {}
      setVisibleEdgeBlocks() {}
      setNodeScale() {}
      rewind() {}
      pinDisplay(index: number, x: number, y: number) {
        pinDisplayCalls.push({ index, x, y });
      }
      resize() {}
      render() {
        return { nodes: 0, edges: 0, drawCalls: 0, frameMs: 0, gpu: "fake" };
      }
      pick() {
        return gpuPickResult;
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

function nodeScreen(index: number): { x: number; y: number } {
  const p = readProbe();
  const node = p.nodes[index];
  return realWorldToScreen(p.camera, p.size, node.x, node.y);
}

describe("GPU graph pointer interactions", () => {
  it("clicking a node at its projected screen position opens that note via the CPU pick path", async () => {
    // GPU colour-id pick returns a miss here, exercising the CPU fallback with
    // the real screen→world camera math.
    gpuPickResult = -1;
    const s = nodeScreen(0);
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]')!;
    await act(async () => {
      canvas.dispatchEvent(pointerEvent("pointerdown", s.x, s.y));
      canvas.dispatchEvent(pointerEvent("pointerup", s.x, s.y));
    });
    expect(fakeApp.workspace.openFile).toHaveBeenCalledTimes(1);
    expect(fakeApp.workspace.openFile).toHaveBeenCalledWith("a.adoc");
  });

  it("dragging a node pins it to the pointer, wakes its neighbourhood and never opens the note", async () => {
    const before = readProbe().camera;
    const s = nodeScreen(1);
    const toX = s.x + 40;
    const toY = s.y + 25;
    const expectedWorld = realScreenToWorld(before, VIEWPORT, toX, toY);
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]')!;
    await act(async () => {
      canvas.dispatchEvent(pointerEvent("pointerdown", s.x, s.y));
      canvas.dispatchEvent(pointerEvent("pointermove", toX, toY));
      canvas.dispatchEvent(pointerEvent("pointerup", toX, toY));
    });

    expect(fakeApp.workspace.openFile).not.toHaveBeenCalled();
    expect(handleSpy.pin).toHaveBeenCalled();
    const [pinIndex, pinX, pinY] = handleSpy.pin.mock.calls.at(-1) as [number, number, number];
    expect(pinIndex).toBe(1);
    expect(pinX).toBeCloseTo(expectedWorld.x, 5);
    expect(pinY).toBeCloseTo(expectedWorld.y, 5);
    expect(handleSpy.wake).toHaveBeenCalledWith([1]);
    expect(handleSpy.unpin).toHaveBeenCalledWith(1);
    // Renderer receives the same pinned display position for the shared
    // node/edge position buffers, so attached edges follow the dragged node.
    const lastPin = pinDisplayCalls.at(-1);
    expect(lastPin?.index).toBe(1);
    expect(lastPin?.x).toBeCloseTo(expectedWorld.x, 5);
    expect(lastPin?.y).toBeCloseTo(expectedWorld.y, 5);
    // Node drags must not pan the camera.
    expect(readProbe().camera.x).toBeCloseTo(before.x, 6);
    expect(readProbe().camera.y).toBeCloseTo(before.y, 6);
    expect(readProbe().camera.k).toBeCloseTo(before.k, 6);
  });

  it("clicking empty canvas opens nothing, and dragging it pans the camera instead of moving nodes", async () => {
    const before = readProbe().camera;
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]')!;
    // Empty top-left corner of the fitted viewport.
    await act(async () => {
      canvas.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      canvas.dispatchEvent(pointerEvent("pointerup", 10, 10));
    });
    expect(fakeApp.workspace.openFile).not.toHaveBeenCalled();
    expect(handleSpy.pin).not.toHaveBeenCalled();
    expect(readProbe().camera).toEqual(before);

    await act(async () => {
      canvas.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      canvas.dispatchEvent(pointerEvent("pointermove", 60, 40));
      canvas.dispatchEvent(pointerEvent("pointerup", 60, 40));
    });
    const after = readProbe().camera;
    expect(after.k).toBeCloseTo(before.k, 6);
    expect(after.x).toBeCloseTo(before.x - 50 / before.k, 5);
    expect(after.y).toBeCloseTo(before.y - 30 / before.k, 5);
    expect(handleSpy.pin).not.toHaveBeenCalled();
    expect(fakeApp.workspace.openFile).not.toHaveBeenCalled();
    // The renderer is handed the panned camera on the next painted frame.
    await flushRaf();
    expect(lastCamera.x).toBeCloseTo(after.x, 5);
    expect(lastCamera.y).toBeCloseTo(after.y, 5);
  });

  it("double-click refits the camera to the graph bounds after panning", async () => {
    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="gpu-canvas"]')!;
    await act(async () => {
      canvas.dispatchEvent(pointerEvent("pointerdown", 10, 10));
      canvas.dispatchEvent(pointerEvent("pointermove", 80, 60));
      canvas.dispatchEvent(pointerEvent("pointerup", 80, 60));
    });
    expect(readProbe().camera.x).not.toBeCloseTo(realFitBounds(BOUNDS, VIEWPORT, 40).x, 3);
    await act(async () => {
      canvas.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    const fit = realFitBounds(BOUNDS, VIEWPORT, 40);
    const after = readProbe().camera;
    expect(after.x).toBeCloseTo(fit.x, 5);
    expect(after.y).toBeCloseTo(fit.y, 5);
    expect(after.k).toBeCloseTo(fit.k, 5);
  });
});