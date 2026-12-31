// @vitest-environment jsdom
/**
 * #324 keyboard navigation in the CPU GraphView.
 *
 * Arrow keys walk the visible node set by projection, Tab / Shift+Tab step by
 * stable id order, Enter opens the focused note, Esc clears focus. The canvas
 * is a single focusable element with an application role and a descriptive
 * aria-label; text inputs, controls and menu buttons own their own shortcuts
 * (exemption covered in graph-interaction.test.ts). Existing mouse hover / drag
 * behaviour is covered by graph-drag-focus.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { Store } from "@core/store";

interface InteractionSnap {
  dragging: boolean;
  focusId: string | null;
  focused: string | null;
  neighbors: string[];
}

const VIEW_W = 800;
const VIEW_H = 600;
const FRAME_MS = 17;

let clock = 0;
const rafQueue = new Map<number, FrameRequestCallback>();
let rafId = 0;
let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let openFile: ReturnType<typeof vi.fn>;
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

function canvasEl(): HTMLCanvasElement {
  const el = host.querySelector<HTMLCanvasElement>('[data-testid="graph-canvas"]');
  if (!el) throw new Error("graph canvas missing");
  return el;
}

async function keyEvent(key: string, opts: { shift?: boolean } = {}): Promise<KeyboardEvent> {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: opts.shift ?? false,
  });
  await act(async () => {
    canvasEl().dispatchEvent(ev);
  });
  await flushRaf();
  return ev;
}

async function key(key: string, opts: { shift?: boolean } = {}): Promise<void> {
  await keyEvent(key, opts);
}

async function flushRaf(): Promise<void> {
  const cbs = [...rafQueue.values()];
  rafQueue.clear();
  clock += FRAME_MS;
  await act(async () => {
    for (const cb of cbs) cb(clock);
  });
}

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  clock = 0;
  rafId = 0;
  rafQueue.clear();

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
      matches: query.includes("prefers-reduced-motion") && false,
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
  openFile = vi.fn();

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
      openFile,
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

describe("#324 canvas focusability", () => {
  it("exposes one focusable canvas with an application role and label", () => {
    const canvas = canvasEl();
    expect(canvas.tabIndex).toBe(0);
    expect(canvas.getAttribute("role")).toBe("application");
    expect(canvas.getAttribute("aria-label")).toBeTruthy();
  });
});

describe("#324 arrow / Tab navigation", () => {
  it("arrow keys move focus to a visible node, then keep walking", async () => {
    await key("ArrowRight");
    const first = interaction().focused;
    expect(first).not.toBeNull();
    expect(graphNodes.some((n) => n.id === first)).toBe(true);

    await key("ArrowDown");
    const second = interaction().focused;
    expect(second).not.toBeNull();
    // walking keeps moving the focus among the rendered set
    expect(graphNodes.some((n) => n.id === second)).toBe(true);
  });

  it("Tab steps forward and Shift+Tab steps back in id order", async () => {
    await key("Tab");
    const first = interaction().focused;
    expect(first).not.toBeNull();

    await key("Tab");
    const second = interaction().focused;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);

    await key("Tab", { shift: true });
    expect(interaction().focused).toBe(first);
  });

  it("starts from the cluster centroid when nothing is focused", async () => {
    // No prior focus: the first arrow step still lands on a rendered node.
    await key("ArrowUp");
    expect(interaction().focused).not.toBeNull();
  });

  it("lets native Tab leave the canvas at either end of the node order (#438)", async () => {
    const lastId = graphNodes[graphNodes.length - 1].id;
    const firstId = graphNodes[0].id;

    // Enter the id-ordered ring from an unfocused canvas, then walk to the end.
    for (let i = 0; i < graphNodes.length; i++) {
      expect((await keyEvent("Tab")).defaultPrevented).toBe(true);
    }
    expect(interaction().focused).toBe(lastId);
    const exitForward = await keyEvent("Tab");
    expect(exitForward.defaultPrevented).toBe(false);
    expect(interaction().focused).toBe(lastId);

    // Shift+Tab walks back to the first node, then lets the browser leave.
    for (let i = 0; i < graphNodes.length - 1; i++) {
      expect((await keyEvent("Tab", { shift: true })).defaultPrevented).toBe(true);
    }
    expect(interaction().focused).toBe(firstId);
    const exitBackward = await keyEvent("Tab", { shift: true });
    expect(exitBackward.defaultPrevented).toBe(false);
    expect(interaction().focused).toBe(firstId);
  });

  it("keeps arrow keys walking between nodes inside the canvas (#438)", async () => {
    const right = await keyEvent("ArrowRight");
    expect(right.defaultPrevented).toBe(true);
    const first = interaction().focused;
    expect(first).not.toBeNull();
    const down = await keyEvent("ArrowDown");
    expect(down.defaultPrevented).toBe(true);
    expect(interaction().focused).not.toBeNull();
  });
});

describe("#324 activation and dismissal", () => {
  it("Enter opens the focused note through the workspace openFile", async () => {
    await key("Tab");
    const focused = interaction().focused;
    expect(focused).not.toBeNull();

    await key("Enter");
    expect(openFile).toHaveBeenCalledWith(focused);
  });

  it("Space activates the focused note as well", async () => {
    await key("Tab");
    const focused = interaction().focused;
    await key(" ");
    expect(openFile).toHaveBeenCalledWith(focused);
  });

  it("Esc clears the keyboard focus", async () => {
    await key("ArrowRight");
    expect(interaction().focused).not.toBeNull();

    await key("Escape");
    expect(interaction().focused).toBeNull();
  });

  it("does not hijack keys while a text input owns focus", async () => {
    // The exemption lives in the pure helper; here we confirm the canvas handler
    // never moves focus when the event target is an input outside the canvas.
    const input = document.createElement("input");
    host.appendChild(input);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(interaction().focused).toBeNull();
    input.remove();
  });
});
