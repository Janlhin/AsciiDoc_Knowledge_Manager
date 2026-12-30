// @vitest-environment jsdom
/**
 * #323 CPU graph interaction regressions:
 *  - dragging a node keeps it the focus target (direct neighbours + incident
 *    edges stay lit), then releases with a soft sim settle instead of freezing;
 *  - hover/selected focus fades in over frames; `prefers-reduced-motion: reduce`
 *    snaps the level straight to the target;
 *  - density presets write force/display values; reset restores the defaults.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { Store } from "@core/store";

interface InteractionSnap {
  dragging: boolean;
  focusId: string | null;
  focusAlpha: number;
  neighbors: string[];
  alphaTarget: number | null;
  repel: number;
  linkDistance: number;
}

interface CameraSnap {
  transform: { x: number; y: number; k: number };
}

const VIEW_W = 800;
const VIEW_H = 600;
const FRAME_MS = 17;

let clock = 0;
let rafId = 0;
const rafQueue = new Map<number, FrameRequestCallback>();
let reduceMotion = false;
let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let lastActiveFile: Store<string | null>;
let revision: Store<number>;
let graphNodes: { id: string; label: string; resolved: boolean; degree: number }[];
let graphEdges: { source: string; target: string; broken?: boolean }[];

const originalRaf = globalThis.requestAnimationFrame;
const originalCancel = globalThis.cancelAnimationFrame;
const originalMatchMedia = window.matchMedia;

function interaction(): InteractionSnap {
  const g = globalThis as unknown as {
    __geodeGraphInteraction?: () => InteractionSnap;
  };
  if (!g.__geodeGraphInteraction) throw new Error("interaction probe missing");
  return g.__geodeGraphInteraction();
}

function camera(): CameraSnap {
  const g = globalThis as unknown as {
    __geodeGraphCamera?: () => CameraSnap;
  };
  if (!g.__geodeGraphCamera) throw new Error("camera probe missing");
  return g.__geodeGraphCamera();
}

function layoutNodes(): { id: string; x: number; y: number }[] {
  const g = globalThis as unknown as {
    __geodeGraphLayoutStats?: () => { nodes: { id: string; x: number; y: number }[] } | null;
  };
  return g.__geodeGraphLayoutStats?.()?.nodes ?? [];
}

async function flushRaf(): Promise<void> {
  const cbs = [...rafQueue.values()];
  rafQueue.clear();
  clock += FRAME_MS;
  await act(async () => {
    for (const cb of cbs) cb(clock);
  });
}

async function driveUntil(cond: () => boolean, maxFrames = 400): Promise<boolean> {
  for (let i = 0; i < maxFrames && !cond(); i++) await flushRaf();
  return cond();
}

function canvasEl(): HTMLCanvasElement {
  const el = host.querySelector<HTMLCanvasElement>('[data-testid="graph-canvas"]');
  if (!el) throw new Error("graph canvas missing");
  return el;
}

function fireAt(graphX: number, graphY: number, type: string): void {
  const t = camera().transform;
  const Ctor = typeof globalThis.PointerEvent === "function" ? PointerEvent : MouseEvent;
  canvasEl().dispatchEvent(
    new Ctor(type, {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: graphX * t.k + t.x,
      clientY: graphY * t.k + t.y,
    }),
  );
}

function nodeAt(id: string): { id: string; x: number; y: number } {
  const n = layoutNodes().find((x) => x.id === id);
  if (!n) throw new Error(`node ${id} missing`);
  return n;
}

async function click(testid: string): Promise<void> {
  await act(async () => {
    const el = host.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`);
    if (!el) throw new Error(`missing control ${testid}`);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  clock = 0;
  rafId = 0;
  rafQueue.clear();
  reduceMotion = false;

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => rafQueue.delete(id);
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") && reduceMotion,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      onchange: null,
      dispatchEvent: () => false,
    }),
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, VIEW_W, VIEW_H),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => new Proxy({}, { get: () => () => undefined }) as unknown as CanvasRenderingContext2D,
  );
  if (typeof globalThis.Path2D === "undefined") {
    (globalThis as Record<string, unknown>).Path2D = class {
      moveTo() {}
      arc() {}
      closePath() {}
    };
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  graphNodes = Array.from({ length: 6 }, (_, i) => ({
    id: `n${String(i).padStart(2, "0")}.adoc`,
    label: `n${i}`,
    resolved: true,
    degree: i === 0 || i === 5 ? 1 : 2,
  }));
  graphEdges = graphNodes.slice(0, -1).map((n, i) => ({
    source: n.id,
    target: graphNodes[i + 1].id,
  }));
  revision = new Store(0);
  lastActiveFile = new Store<string | null>(null);

  const fakeApp = {
    metadata: {
      revision,
      getGraph: () => ({ nodes: graphNodes, edges: graphEdges }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
    },
    workspace: {
      lastActiveFile,
      referenceReport: new Store({ entries: [] }),
      openLocalGraphRequest: new Store(false),
      openFile: vi.fn(),
      requestSearch: vi.fn(),
      getActiveFile: () => null,
      openGpuGraph: vi.fn(),
      requestRevealInExplorer: vi.fn(),
    },
    events: { on: () => () => undefined },
    vault: {},
  };
  vi.doMock("@app/AppContext", () => ({ useApp: () => fakeApp }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));

  const react = await import("react");
  act = react.act;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const { GraphView } = await import("@features/graph/GraphView");
  await act(async () => {
    root.render(react.createElement(GraphView));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  await flushRaf();
  await driveUntil(() => layoutNodes().length === graphNodes.length, 400);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  vi.restoreAllMocks();
});

describe("#323 drag physics and focus highlight", () => {
  it("keeps the dragged node focused and lights its direct neighbours", async () => {
    const a = nodeAt("n00.adoc");
    fireAt(a.x, a.y, "pointerdown");
    await flushRaf();

    let snap = interaction();
    expect(snap.dragging).toBe(true);
    expect(snap.focusId).toBe("n00.adoc");
    expect(snap.neighbors).toContain("n01.adoc");

    // dragging the pointer keeps the node pinned; adjacency stays lit
    fireAt(a.x + 20, a.y + 10, "pointermove");
    await flushRaf();
    snap = interaction();
    expect(snap.dragging).toBe(true);
    expect(snap.focusId).toBe("n00.adoc");

    fireAt(a.x + 20, a.y + 10, "pointerup");
    await flushRaf();
    snap = interaction();
    expect(snap.dragging).toBe(false);
    expect(snap.focusId).toBeNull();
    // soft settle: sim stays warm briefly, then cools to alphaTarget 0
    expect(snap.alphaTarget).not.toBeNull();
    expect(snap.alphaTarget!).toBeGreaterThan(0);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(interaction().alphaTarget).toBe(0);
  });

  it("eases focus alpha toward 1 when hovering a node", async () => {
    const b = nodeAt("n01.adoc");
    fireAt(b.x, b.y, "pointermove");
    await flushRaf();
    let snap = interaction();
    expect(snap.focusId).toBe("n01.adoc");
    // eased: not snapped to 1 on the very first frame
    expect(snap.focusAlpha).toBeGreaterThan(0);
    expect(snap.focusAlpha).toBeLessThan(1);

    await driveUntil(() => interaction().focusAlpha >= 0.99, 60);
    snap = interaction();
    expect(snap.focusAlpha).toBeCloseTo(1, 2);
  });

  it("snaps focus alpha to the target under reduced motion", async () => {
    reduceMotion = true;
    // remount so the reduced-motion reader picks the current flag
    await act(async () => {
      root.unmount();
    });
    host.remove();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = (await import("react-dom/client")).createRoot(host);
    const { GraphView } = await import("@features/graph/GraphView");
    await act(async () => {
      root.render((await import("react")).createElement(GraphView));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await flushRaf();
    await driveUntil(() => layoutNodes().length === graphNodes.length, 400);

    const b = nodeAt("n02.adoc");
    fireAt(b.x, b.y, "pointermove");
    await flushRaf();
    const snap = interaction();
    expect(snap.focusId).toBe("n02.adoc");
    expect(snap.focusAlpha).toBe(1);
  });
});

describe("#323 density presets", () => {
  it("applies compact / spacious presets and resets back to defaults", async () => {
    await click("graph-settings-toggle");

    await click("graph-preset-compact");
    let snap = interaction();
    expect(snap.repel).toBe(120);
    expect(snap.linkDistance).toBe(55);

    await click("graph-preset-spacious");
    snap = interaction();
    expect(snap.repel).toBe(320);
    expect(snap.linkDistance).toBe(95);

    await click("graph-settings-reset");
    snap = interaction();
    expect(snap.repel).toBe(200);
    expect(snap.linkDistance).toBe(70);
  });
});
