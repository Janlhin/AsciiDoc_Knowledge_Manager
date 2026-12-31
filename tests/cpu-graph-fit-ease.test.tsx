// @vitest-environment jsdom
/**
 * #256 CPU graph camera regressions.
 *
 * Drives the real Canvas2D `GraphView` with a deterministic rAF queue and a
 * virtual clock so the d3-force settle and the eased auto-fit can be sampled
 * frame by frame. Pins:
 *  - first settle computes exactly one fit and eases into it (no instant jump);
 *  - local re-anchor fits once at settle, with no pre-fit + settle-fit double jump;
 *  - user pan/wheel in the current layout suppresses (or interrupts) auto-fit;
 *  - `prefers-reduced-motion: reduce` snaps straight to the fitted camera.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { Store } from "@core/store";

interface CameraSnap {
  transform: { x: number; y: number; k: number };
  fitCount: number;
  autoFitCount: number;
  tweening: boolean;
  reducedMotion: boolean;
  tweenMs: number;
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

function camera(): CameraSnap {
  const g = globalThis as unknown as { __geodeGraphCamera?: () => CameraSnap };
  const snap = g.__geodeGraphCamera?.();
  if (!snap) throw new Error("graph camera probe missing");
  return snap;
}

async function flushRaf(): Promise<void> {
  const cbs = [...rafQueue.values()];
  rafQueue.clear();
  clock += FRAME_MS;
  await act(async () => {
    for (const cb of cbs) cb(clock);
  });
}

/** Wait for the rebuild debounce (wall clock) without advancing rAF frames. */
async function waitDebounce(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 280));
  });
}

async function driveUntil(
  cond: () => boolean,
  maxFrames = 400,
  onFrame?: (snap: CameraSnap) => void,
): Promise<boolean> {
  for (let i = 0; i < maxFrames && !cond(); i++) {
    await flushRaf();
    onFrame?.(camera());
  }
  return cond();
}

function canvasEl(): HTMLCanvasElement {
  const el = host.querySelector<HTMLCanvasElement>('[data-testid="graph-canvas"]');
  if (!el) throw new Error("graph canvas missing");
  return el;
}

function click(testid: string): Promise<void> {
  return act(async () => {
    const el = host.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`);
    if (!el) throw new Error(`missing control ${testid}`);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function wheel(deltaY: number): Promise<void> {
  return act(async () => {
    canvasEl().dispatchEvent(
      new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true, clientX: 400, clientY: 300 }),
    );
  });
}

function probe(name: string, ...args: unknown[]): Promise<void> {
  return act(async () => {
    const fn = (globalThis as Record<string, unknown>)[name] as
      | ((...a: unknown[]) => void)
      | undefined;
    fn?.(...args);
  });
}

function snapshots(): Array<{ id: string }> {
  return (
    (globalThis as Record<string, unknown>).__geodeGraphSnapshots?.() as
      | Array<{ id: string }>
      | undefined
  ) ?? [];
}

function pan(dx: number): Promise<void> {
  return act(async () => {
    const el = canvasEl();
    const opts = { bubbles: true, button: 0, pointerId: 1, clientX: 10, clientY: 10 };
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new PointerEvent("pointermove", { ...opts, clientX: 10 + dx, clientY: 10 + dx }));
    el.dispatchEvent(new PointerEvent("pointerup", { ...opts, clientX: 10 + dx, clientY: 10 + dx }));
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
  globalThis.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id);
  };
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

  graphNodes = Array.from({ length: 16 }, (_, i) => ({
    id: `n${String(i).padStart(2, "0")}.adoc`,
    label: `n${i}`,
    resolved: true,
    degree: i === 0 || i === 15 ? 1 : 2,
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
  await flushRaf(); // initial measure()
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancel;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: originalMatchMedia,
  });
  vi.restoreAllMocks();
});

describe("#256 CPU graph first-open fit", () => {
  it("fits once at first settle with an eased camera move instead of a sudden jump", async () => {
    expect(camera().fitCount).toBe(0);
    expect(camera().transform.k).toBe(1);

    const ks: number[] = [];
    const settled = await driveUntil(() => camera().fitCount >= 1, 400, (s) => ks.push(s.transform.k));
    expect(settled).toBe(true);
    expect(camera().autoFitCount).toBe(1);
    expect(camera().tweening).toBe(true);
    expect(camera().tweenMs).toBeGreaterThanOrEqual(200);

    // Continue until the eased transition lands; sample every frame.
    const eased = await driveUntil(() => !camera().tweening, 40, (s) => ks.push(s.transform.k));
    expect(eased).toBe(true);
    const finalK = camera().transform.k;
    expect(finalK).toBeGreaterThan(0.15);
    expect(finalK).not.toBeCloseTo(1, 2);

    const totalDelta = Math.abs(finalK - 1);
    expect(totalDelta).toBeGreaterThan(0.05);
    let maxStep = 0;
    for (let i = 1; i < ks.length; i++) {
      const step = Math.abs(ks[i] - ks[i - 1]);
      maxStep = Math.max(maxStep, step);
      // never a one-frame jump from k=1 to the fitted scale
      expect(step).toBeLessThan(totalDelta * 0.4);
    }
    // multiple distinct intermediate frames, monotonically approaching the target
    expect(new Set(ks.map((k) => Math.round(k * 1000))).size).toBeGreaterThan(5);
    expect(ks[0]).toBeCloseTo(1, 2);
    expect(ks[ks.length - 1]).toBeCloseTo(finalK, 5);

    // No delayed second fit; an explicit toolbar fit lands on the same target.
    await driveUntil(() => false, 20);
    expect(camera().fitCount).toBe(1);
    expect(camera().autoFitCount).toBe(1);
    const easedTransform = { ...camera().transform };
    await click("graph-fit");
    expect(camera().fitCount).toBe(2);
    expect(camera().autoFitCount).toBe(1);
    expect(camera().transform.k).toBeCloseTo(easedTransform.k, 5);
    expect(camera().transform.x).toBeCloseTo(easedTransform.x, 5);
    expect(camera().transform.y).toBeCloseTo(easedTransform.y, 5);
  });

  it("local re-anchor fits once at settle without a pre-fit + settle-fit double jump", async () => {
    // Enter local mode and settle on the first anchor.
    await click("graph-mode-local");
    await waitDebounce();
    await act(async () => {
      lastActiveFile.set("n00.adoc");
    });
    await waitDebounce();
    expect(await driveUntil(() => camera().fitCount >= 1, 400)).toBe(true);
    expect(await driveUntil(() => !camera().tweening, 40)).toBe(true);
    const before = camera();
    expect(before.autoFitCount).toBe(1);

    // Re-anchor to a different local neighborhood: exactly one fit, eased.
    await act(async () => {
      lastActiveFile.set("n15.adoc");
    });
    await waitDebounce();
    // No immediate pre-fit while the debounce/rebuild is pending.
    expect(camera().fitCount).toBe(before.fitCount);
    const samples: CameraSnap["transform"][] = [];
    expect(
      await driveUntil(() => camera().fitCount > before.fitCount, 400, (s) => samples.push({ ...s.transform })),
    ).toBe(true);
    expect(camera().fitCount).toBe(before.fitCount + 1);
    expect(camera().autoFitCount).toBe(before.autoFitCount + 1);
    expect(camera().tweening).toBe(true);
    expect(
      await driveUntil(() => !camera().tweening, 40, (s) => samples.push({ ...s.transform })),
    ).toBe(true);
    expect(camera().fitCount).toBe(before.fitCount + 1);
    expect(camera().autoFitCount).toBe(before.autoFitCount + 1);
    // Eased (pan/zoom moves across multiple frames), not a one-frame snap.
    const frames = new Set(
      samples.map((p) => `${p.x.toFixed(3)},${p.y.toFixed(3)},${p.k.toFixed(4)}`),
    );
    expect(frames.size).toBeGreaterThan(4);
  });

  it("suppresses auto-fit after user pan/wheel in the current layout", async () => {
    // Interact while the first layout is still converging (before settle).
    expect(camera().fitCount).toBe(0);
    await wheel(-120);
    const zoomedK = camera().transform.k;
    expect(zoomedK).not.toBe(1);
    expect(await driveUntil(() => camera().fitCount > 0, 400)).toBe(false);
    expect(camera().autoFitCount).toBe(0);
    expect(camera().transform.k).toBeCloseTo(zoomedK, 5);

    // Also verify a pan interrupts a running eased auto-fit.
    await click("graph-fit"); // explicit fit marks interaction for this layout
    await pan(30);
    const pannedX = camera().transform.x;
    await driveUntil(() => false, 40);
    expect(camera().transform.x).toBeCloseTo(pannedX, 5);
  });

  it("snaps directly to the fitted camera when reduced motion is preferred", async () => {
    reduceMotion = true;
    expect(camera().reducedMotion).toBe(true);
    expect(await driveUntil(() => camera().fitCount >= 1, 400)).toBe(true);
    expect(camera().autoFitCount).toBe(1);
    // No tween started: the very first frame after settle is already final.
    expect(camera().tweening).toBe(false);
    const snapped = { ...camera().transform };
    await click("graph-fit");
    expect(camera().transform.k).toBeCloseTo(snapped.k, 5);
    expect(camera().transform.x).toBeCloseTo(snapped.x, 5);
    expect(camera().transform.y).toBeCloseTo(snapped.y, 5);
    expect(camera().autoFitCount).toBe(1);
  });

  it("cancels an in-flight eased auto-fit when the user zooms", async () => {
    expect(await driveUntil(() => camera().fitCount >= 1, 400)).toBe(true);
    expect(camera().tweening).toBe(true);
    const midK = camera().transform.k;
    await wheel(240);
    expect(camera().tweening).toBe(false);
    const userK = camera().transform.k;
    expect(userK).toBeLessThan(midK);
    await driveUntil(() => false, 40);
    expect(camera().transform.k).toBeCloseTo(userK, 5);
    expect(camera().autoFitCount).toBe(1);
  });
});

describe("#440 snapshot restore camera", () => {
  it("does not fit the stale layout before the rebuild debounce; settle fits the restored layout once", async () => {
    expect(await driveUntil(() => camera().fitCount >= 1, 400)).toBe(true);
    expect(await driveUntil(() => !camera().tweening, 40)).toBe(true);

    await probe("__geodeGraphSaveSnapshot", "global view");
    expect(snapshots()).toHaveLength(1);
    const id = snapshots()[0].id;

    // Switch to local mode with an anchor and settle under the new camera scope.
    await click("graph-mode-local");
    await waitDebounce();
    await act(async () => {
      lastActiveFile.set("n00.adoc");
    });
    await waitDebounce();
    expect(await driveUntil(() => camera().autoFitCount >= 2, 400)).toBe(true);
    expect(await driveUntil(() => !camera().tweening, 40)).toBe(true);
    const before = camera();

    // Restoring the global snapshot changes prefs; rebuild is debounced 250ms.
    await probe("__geodeGraphRestoreSnapshot", id);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    // Past the old premature 80ms fitToView(), still before rebuild: no fit on old nodes.
    expect(camera().fitCount).toBe(before.fitCount);
    expect(camera().autoFitCount).toBe(before.autoFitCount);

    await waitDebounce();
    expect(await driveUntil(() => camera().autoFitCount > before.autoFitCount, 400)).toBe(true);
    expect(await driveUntil(() => !camera().tweening, 40)).toBe(true);
    expect(camera().fitCount).toBe(before.fitCount + 1);
    expect(camera().autoFitCount).toBe(before.autoFitCount + 1);
  });
});
