// @vitest-environment jsdom
/**
 * #323 follow-up: FLIP-style migration between mode / filter layouts.
 *
 * Nodes that enter after a mode / filter / display switch slide in from the old
 * cluster centroid over ~220 ms. Under `prefers-reduced-motion: reduce` they
 * land directly, and a manual pan / zoom / drag interrupts the migration and
 * snaps the entering nodes to their targets. The folder fold transition itself
 * is covered by folder-graph-view.test.tsx; the pure focus helpers live in
 * graph-interaction.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { Store } from "@core/store";

interface InteractionSnap {
  migrating: boolean;
  focusId: string | null;
  focused: string | null;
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
let reduceMotion = false;
let lastActiveFile: Store<string | null>;
let revision: Store<number>;
let liveNodes: { id: string; label: string; resolved: boolean; degree: number }[];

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

async function flushRaf(): Promise<void> {
  const cbs = [...rafQueue.values()];
  rafQueue.clear();
  clock += FRAME_MS;
  await act(async () => {
    for (const cb of cbs) cb(clock);
  });
}

const baseNodes = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `n${String(i).padStart(2, "0")}.adoc`,
    label: `n${i}`,
    resolved: true,
    degree: 1,
  }));

async function mount(): Promise<void> {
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
    () =>
      new Proxy(
        { measureText: () => ({ width: 10 }) },
        { get: (t, p) => (p in t ? (t as Record<string, unknown>)[p] : () => undefined) },
      ) as unknown as CanvasRenderingContext2D,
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

  liveNodes = baseNodes(6);
  revision = new Store(0);
  lastActiveFile = new Store<string | null>(null);

  const edges = () => liveNodes.slice(0, -1).map((n, i) => ({
    source: n.id,
    target: liveNodes[i + 1].id,
  }));

  const fakeApp = {
    metadata: {
      revision,
      getGraph: () => ({ nodes: liveNodes, edges: edges() }),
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
}

/** Append three new notes and bump the revision so a rebuild enters them. */
async function rebuildWithEnteringNodes(): Promise<void> {
  const start = liveNodes.length;
  for (let i = 0; i < 3; i += 1) {
    liveNodes.push({
      id: `n${String(start + i).padStart(2, "0")}.adoc`,
      label: `n${start + i}`,
      resolved: true,
      degree: 1,
    });
  }
  await act(async () => {
    revision.set(1);
  });
  // wait out the rebuild debounce, then drain the migration rAF chain
  await new Promise((r) => setTimeout(r, 300));
  await flushRaf();
}

beforeEach(async () => {
  reduceMotion = false;
  await mount();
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

describe("mode-switch migration", () => {
  it("slides entering nodes on a 220 ms eased migration when motion is allowed", async () => {
    await rebuildWithEnteringNodes();
    // The rebuild opened a migration tween for the three entering notes.
    expect(interaction().migrating).toBe(true);

    // The tween settles on its own: after the migration window it is idle again.
    for (let i = 0; i < 20; i += 1) {
      await flushRaf();
      if (!interaction().migrating) break;
    }
    expect(interaction().migrating).toBe(false);
  });

  it("a manual gesture interrupts the migration and lands nodes on target", async () => {
    await rebuildWithEnteringNodes();
    expect(interaction().migrating).toBe(true);

    // pointerdown on the canvas is the first manual gesture: it cancels the tween.
    await act(async () => {
      canvasEl().dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }),
      );
    });
    await flushRaf();
    expect(interaction().migrating).toBe(false);
  });

  it("lands nodes directly under reduced motion (no migration tween)", async () => {
    reduceMotion = true;
    await act(async () => {
      root.unmount();
    });
    host.remove();
    await mount();

    await rebuildWithEnteringNodes();
    // Reduced motion skips the tween entirely: no active migration after rebuild.
    expect(interaction().migrating).toBe(false);
    for (let i = 0; i < 10; i += 1) await flushRaf();
    expect(interaction().migrating).toBe(false);
  });
});
