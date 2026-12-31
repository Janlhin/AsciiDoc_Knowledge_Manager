// @vitest-environment jsdom
/**
 * #366 regression: the folder-mode "same-folder links" self-loop must be a
 * deliberate closed ring above the folder node (never a stray arc cutting into
 * the circle or crowding the +/- toggle badge), with a discoverable count,
 * legend entry and hover tooltip.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const NOTES = [
  "notes/alpha.adoc",
  "notes/beta.adoc",
  "notes/deep/gamma.adoc",
] as const;

function makeEntries() {
  return [
    {
      path: "notes/alpha.adoc",
      sourceLine: 1,
      target: "beta",
      kind: "wikilink" as const,
      status: "resolved" as const,
      reason: "missing" as const,
      from: 0,
      to: 3,
    },
    {
      path: "notes/beta.adoc",
      sourceLine: 1,
      target: "alpha",
      kind: "wikilink" as const,
      status: "resolved" as const,
      reason: "missing" as const,
      from: 0,
      to: 3,
    },
    {
      path: "notes/alpha.adoc",
      sourceLine: 2,
      target: "beta",
      kind: "wikilink" as const,
      status: "resolved" as const,
      reason: "missing" as const,
      from: 8,
      to: 11,
    },
    {
      path: "notes/deep/gamma.adoc",
      sourceLine: 1,
      target: "ghost",
      kind: "wikilink" as const,
      status: "broken" as const,
      reason: "missing" as const,
      from: 0,
      to: 4,
    },
  ];
}

interface ArcCall {
  x: number;
  y: number;
  r: number;
  start: number;
  end: number;
}

interface TextCall {
  text: string;
  x: number;
  y: number;
}

interface FolderNodeSnap {
  id: string;
  folderId: string | null;
  pseudo: boolean;
  x: number;
  y: number;
  r: number;
  toggleX: number | null;
  toggleY: number | null;
  toggleR: number | null;
}

interface LinkSnap {
  source: string;
  target: string;
  linkKind: string;
  count: number;
}

interface FolderSnap {
  mode: string;
  tweening: boolean;
  transform: { k: number; x: number; y: number };
  nodes: FolderNodeSnap[];
  links: LinkSnap[];
}

let root: Root;
let host: HTMLDivElement;
let arcs: ArcCall[] = [];
let texts: TextCall[] = [];

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  await flush();
  const deadline = Date.now() + 2500;
  let waited = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
    waited += 30;
    const g = globalThis as Record<string, unknown>;
    const snap = (g.__geodeFolderGraph as (() => FolderSnap | null) | undefined)?.();
    if (waited >= 400 && (!snap || snap.tweening !== true)) break;
  }
  await flush();
};

function probe() {
  const g = () => globalThis as Record<string, unknown>;
  return {
    folder: () => ((g().__geodeFolderGraph as (() => FolderSnap | null) | undefined)?.() ?? null),
  };
}

/** Force one fresh Canvas2D frame and collect its draw calls. */
async function redraw() {
  arcs = [];
  texts = [];
  window.dispatchEvent(new Event("resize"));
  const deadline = Date.now() + 500;
  while (arcs.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function mountGraph() {
  vi.resetModules();
  arcs = [];
  texts = [];
  localStorage.clear();

  const ctxStub = {
    setTransform() {}, clearRect() { arcs = []; texts = []; }, translate() {}, scale() {},
    beginPath() {}, closePath() {}, fill() {}, stroke() {}, setLineDash() {}, strokeRect() {}, fillRect() {},
    arc(x: number, y: number, r: number, start: number, end: number) {
      arcs.push({ x, y, r, start, end });
    },
    fillText(text: string, x: number, y: number) {
      texts.push({ text, x, y });
    },
    moveTo() {}, lineTo() {}, quadraticCurveTo() {},
    measureText: (t: string) => ({ width: t.length * 6 }),
    strokeStyle: "", fillStyle: "", globalAlpha: 1, lineWidth: 1,
    font: "", textAlign: "", textBaseline: "",
  };
  class Path2DStub { moveTo() {} lineTo() {} arc() {} }
  vi.stubGlobal("Path2D", Path2DStub);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, type: string) {
    if (type === "2d") return ctxStub as unknown as CanvasRenderingContext2D;
    return null;
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 900, bottom: 600, width: 900, height: 600,
    toJSON: () => ({}),
  } as DOMRect));

  const { Store } = await import("@core/store");
  const { setLocale } = await import("@core/i18n");
  setLocale("zh");
  const report = new Store({
    entries: makeEntries(),
    filesScanned: NOTES.length,
    byStatus: { resolved: 0, broken: 0, unresolved: 0 },
    byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
  });
  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: NOTES.map((id) => ({
          id,
          label: id.split("/").pop()!,
          resolved: true,
          degree: 1,
        })),
        edges: [],
      }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: (link: { target: string }) => {
        const base = (id: string) => id.split("/").pop()!.replace(/\.(adoc|md|txt)$/, "");
        return NOTES.find(
          (id) => id === link.target || id.endsWith("/" + link.target) || base(id) === link.target,
        ) ?? null;
      },
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: report,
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

  const react = await import("react");
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.ResizeObserver === "undefined") {
    (globalThis as Record<string, unknown>).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const { GraphView } = await import("@features/graph/GraphView");
  await react.act(async () => {
    root.render(react.createElement(GraphView));
  });
  await flush();
}

async function switchToFolder() {
  const react = await import("react");
  await react.act(async () => {
    host.querySelector('[data-testid="graph-mode-folder"]')!.dispatchEvent(
      new MouseEvent("click", { bubbles: true }),
    );
  });
  await settle();
}

beforeEach(async () => {
  await mountGraph();
  await switchToFolder();
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

describe("issue #366: folder-mode internal self-loop", () => {
  it("draws a closed small ring completely outside the folder circle and clear of the +/- badge", async () => {
    await redraw();
    const snap = probe().folder()!;
    const internal = snap.links.filter((l) => l.linkKind === "internal");
    expect(internal.length).toBeGreaterThan(0);
    const folderIds = new Set(internal.map((l) => l.source));
    const closedLoops = arcs.filter((a) => Math.abs(a.start) < 1e-6 && Math.abs(a.end - Math.PI * 2) < 1e-6);

    for (const id of folderIds) {
      const node = snap.nodes.find((n) => n.id === id)!;
      expect(node).toBeDefined();
      // The loop must sit above the folder circle, with its bottom strictly
      // above the circle's top edge — never cutting into the node ("呆毛").
      const above = closedLoops.filter(
        (a) => Math.abs(a.x - node.x) < 1 && a.y < node.y - node.r && a.r < node.r,
      );
      expect(above.length).toBeGreaterThanOrEqual(1);
      const loop = above[0];
      expect(loop.y + loop.r).toBeLessThan(node.y - node.r);
      // It must also stay clear of the expand/collapse '+' badge.
      if (node.toggleX !== null && node.toggleY !== null && node.toggleR !== null) {
        expect(Math.hypot(loop.x - node.toggleX, loop.y - node.toggleY)).toBeGreaterThan(
          loop.r + node.toggleR,
        );
      }
    }
  });

  it("labels the loop with its same-folder reference count and explains it in the legend", async () => {
    await redraw();
    const snap = probe().folder()!;
    const internal = snap.links.filter((l) => l.linkKind === "internal");
    expect(internal.length).toBeGreaterThan(0);
    const total = internal.reduce((sum, l) => sum + l.count, 0);
    expect(total).toBe(3);

    expect(texts.some((t) => t.text === String(total))).toBe(true);
    const legend = host.querySelector('[data-testid="graph-legend-internal"]');
    expect(legend).not.toBeNull();
    expect(legend!.textContent).toContain(`${total} 条目录内引用`);
  });

  it("shows a hover tooltip on the internal loop stating the reference count", async () => {
    await redraw();
    const snap = probe().folder()!;
    const internal = snap.links.find((l) => l.linkKind === "internal")!;
    expect(internal).toBeDefined();
    const node = snap.nodes.find((n) => n.id === internal.source)!;
    const loop = arcs.find(
      (a) => Math.abs(a.start) < 1e-6 && Math.abs(a.end - Math.PI * 2) < 1e-6 &&
        Math.abs(a.x - node.x) < 1 && a.y < node.y - node.r && a.r < node.r,
    );
    expect(loop).toBeDefined();
    // Hover the top of the loop (outside the folder circle and its badge).
    const gx = loop!.x;
    const gy = loop!.y - loop!.r;
    const sx = gx * snap.transform.k + snap.transform.x;
    const sy = gy * snap.transform.k + snap.transform.y;
    const Ctor = typeof globalThis.PointerEvent === "function" ? PointerEvent : MouseEvent;
    const react = await import("react");
    await react.act(async () => {
      host.querySelector("canvas")!.dispatchEvent(
        new Ctor("pointermove", { bubbles: true, button: 0, pointerId: 1, clientX: sx, clientY: sy }),
      );
    });
    const tip = host.querySelector('[data-testid="graph-edge-tip"]');
    expect(tip).not.toBeNull();
    expect(tip!.textContent).toContain(`${internal.count} 条目录内引用`);
  });
});
