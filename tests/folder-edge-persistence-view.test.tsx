// @vitest-environment jsdom
/**
 * #322 regression — folder-mode edges must stay rendered during fold transitions
 * and user camera must survive background reference-report refreshes.
 *
 * Root cause pinned here: `rebuild()` pushed representative links with string
 * `source` / `target` and deferred `startSim()` (the only thing that turns strings
 * into node objects via `forceLink.initialize`) until after the 240 ms fold tween.
 * `draw()` skips every link whose endpoints are not objects, so every expand /
 * collapse / collapse-all blinked all edges off — and indefinitely while rAF is
 * paused. Under reduced motion the same un-simulated gap ran anyway.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const NOTES = [
  "notes/alpha.adoc",
  "notes/beta.adoc",
  "other/gamma.adoc",
] as const;

function makeEntries() {
  return [
    {
      path: "notes/alpha.adoc",
      sourceLine: 1,
      target: "other/gamma.adoc",
      kind: "wikilink" as const,
      status: "resolved" as const,
      reason: "missing" as const,
      from: 0,
      to: 10,
    },
    {
      path: "other/gamma.adoc",
      sourceLine: 1,
      target: "notes/alpha.adoc",
      kind: "wikilink" as const,
      status: "resolved" as const,
      reason: "missing" as const,
      from: 0,
      to: 10,
    },
  ];
}

interface CanvasTrace {
  straightSegments: number;
}

let root: Root;
let host: HTMLDivElement;
let trace: CanvasTrace;
let rafQueue: Map<number, FrameRequestCallback>;
let rafId = 0;
let nowMs = 1000;
let reducedMotion = false;

function runFrames(steps: number) {
  for (let s = 0; s < steps; s++) {
    const cbs = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of cbs) cb(nowMs);
  }
}

async function mount(reduced: boolean) {
  // Fake ONLY timers (setTimeout/clearTimeout/setInterval/clearInterval) so GraphView's
  // `window.setTimeout(rebuild, delay)` debounce fires deterministically via
  // `vi.advanceTimersByTime` regardless of CI CPU load; `performance.now` stays mocked
  // by `nowMs` and rAF stays driven by `runFrames`.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.resetModules();
  reducedMotion = reduced;
  trace = { straightSegments: 0 };
  nowMs = 1000;
  rafQueue = new Map();
  rafId = 0;
  localStorage.clear();

  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id);
  };

  const ctxStub = {
    setTransform() {}, clearRect() { trace.straightSegments = 0; }, translate() {}, scale() {},
    beginPath() {}, closePath() {}, fill() {}, stroke() {}, setLineDash() {}, strokeRect() {}, fillRect() {},
    arc() {}, fillText() {}, moveTo() {}, lineTo() { trace.straightSegments += 1; },
    quadraticCurveTo() { trace.straightSegments += 1; },
    measureText: (t: string) => ({ width: t.length * 6 }),
    strokeStyle: "", fillStyle: "", globalAlpha: 1, lineWidth: 1, font: "", textAlign: "", textBaseline: "",
  };
  class Path2DStub { moveTo() {} lineTo() {} arc() {} }
  vi.stubGlobal("Path2D", Path2DStub);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, type: string) {
    if (type === "2d") return ctxStub as unknown as CanvasRenderingContext2D;
    return null;
  });
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
    media: query,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    onchange: null, dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 900, bottom: 600, width: 900, height: 600, toJSON: () => ({}),
  } as DOMRect));

  const { Store } = await import("@core/store");
  const reportStore = new Store<ReturnType<typeof makeReport> | null>(null);
  function makeReport() {
    return {
      entries: makeEntries(),
      filesScanned: NOTES.length,
      byStatus: { resolved: 2, broken: 0, unresolved: 0, "anchor-missing": 0 },
      byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
    };
  }
  reportStore.set(makeReport());

  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({ id, label: id.split("/").pop()!, resolved: true, degree: 1 })),
        edges: [
          { source: "notes/alpha.adoc", target: "other/gamma.adoc" },
          { source: "other/gamma.adoc", target: "notes/alpha.adoc" },
        ],
      }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: (link: { target: string }) => (NOTES as readonly string[]).find((id) => id === link.target) ?? null,
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: reportStore,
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

  if (typeof globalThis.ResizeObserver === "undefined") {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  }

  const react = await import("react");
  const act = react.act;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const { GraphView } = await import("@features/graph/GraphView");
  await act(async () => {
    root.render(react.createElement(GraphView));
    runFrames(5);
  });
  return { act, reportStore, makeReport };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  const react = await import("react");
  await react.act(async () => {
    root?.unmount();
  });
  host?.remove();
});

async function settleGraph(act: (fn: () => Promise<void> | void) => Promise<void>) {
  await act(async () => {
    for (let i = 0; i < 40; i++) {
      nowMs += 50;
      vi.advanceTimersByTime(50);
      await Promise.resolve();
      runFrames(4);
    }
    // One trailing frame so any draw queued by a microtask effect is painted.
    await Promise.resolve();
    runFrames(4);
  });
}

describe("#322 folder edges persist across transitions and report updates", () => {
  it("keeps representative edges drawn on the canvas during the fold tween (before startSim timer)", async () => {
    const { act } = await mount(false);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="graph-mode-folder"]')!.click();
    });
    await settleGraph(act);
    expect(trace.straightSegments).toBeGreaterThan(0);

    // Trigger an unfold tween: inside act, advance only 60ms (< 240ms tween) so
    // the tween is still running and the deferred startSim has NOT fired yet.
    await act(async () => {
      const toggle = (globalThis as Record<string, unknown>).__geodeFolderToggle as ((id: string) => void) | undefined;
      if (toggle) toggle("notes");
      nowMs += 60;
      runFrames(3);
    });
    const snap = (globalThis as Record<string, unknown>).__geodeFolderGraph as () => { tweening: boolean };
    expect(snap().tweening).toBe(true);
    // Edges must not vanish while tweening.
    expect(trace.straightSegments).toBeGreaterThan(0);
  });

  it("does not hold back the simulation for 240ms when reduced motion is preferred", async () => {
    const { act } = await mount(true);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="graph-mode-folder"]')!.click();
    });
    await settleGraph(act);

    await act(async () => {
      const toggle = (globalThis as Record<string, unknown>).__geodeFolderToggle as ((id: string) => void) | undefined;
      if (toggle) toggle("notes");
      nowMs += 10;
      runFrames(2);
    });
    const snap = (globalThis as Record<string, unknown>).__geodeFolderGraph as () => { tweening: boolean };
    expect(snap().tweening).toBe(false);
    expect(trace.straightSegments).toBeGreaterThan(0);
  });

  it("does not re-auto-fit over the user's manual zoom when a reference report refreshes", async () => {
    const { act, reportStore, makeReport } = await mount(true);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="graph-mode-folder"]')!.click();
    });
    await settleGraph(act);

    const canvas = host.querySelector<HTMLCanvasElement>('[data-testid="graph-canvas"]') ?? host.querySelector("canvas")!;
    await act(async () => {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true, cancelable: true }));
      runFrames(2);
    });
    const camProbe = (): { transform: { x: number; y: number; k: number } } =>
      (globalThis as unknown as { __geodeGraphCamera: () => { transform: { x: number; y: number; k: number } } }).__geodeGraphCamera();
    const afterUser = camProbe().transform;
    expect(afterUser.k).not.toBe(1);

    await act(async () => {
      reportStore.set(makeReport());
      for (let i = 0; i < 25; i++) {
        nowMs += 50;
        vi.advanceTimersByTime(50);
        await Promise.resolve();
        runFrames(4);
      }
    });
    const afterReport = camProbe().transform;
    expect(afterReport.k).toBeCloseTo(afterUser.k, 5);
  });
});
