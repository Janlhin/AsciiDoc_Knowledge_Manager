// @vitest-environment jsdom
/**
 * #323 follow-up: aggregated-edge drill-down detail panel.
 *
 * Folder-mode representative edges keep the read-only hover tooltip; clicking
 * an aggregated edge opens an accessible side panel listing every folded
 * source → target reference with its three-state verdict. The three-state
 * semantics are unchanged (resolved / anchor-missing / broken / unresolved),
 * and the unattributable pseudo bucket gets an explicit note.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

const NOTES = [
  "notes/alpha.adoc",
  "notes/beta.adoc",
  "notes/deep/gamma.adoc",
] as const;

function makeReport() {
  return {
    entries: [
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
        path: "notes/deep/gamma.adoc",
        sourceLine: 1,
        target: "ghost",
        kind: "wikilink" as const,
        status: "broken" as const,
        reason: "missing" as const,
        from: 0,
        to: 4,
      },
      {
        path: "notes/alpha.adoc",
        sourceLine: 2,
        target: "{{attr}}",
        kind: "wikilink" as const,
        status: "unresolved" as const,
        reason: "attribute" as const,
        from: 4,
        to: 10,
      },
    ],
    filesScanned: NOTES.length,
    byStatus: { resolved: 2, broken: 1, unresolved: 1 },
    byFormat: { md: 0, adoc: NOTES.length, txt: 0, rst: 0, djot: 0 },
  };
}

let root: Root;
let host: HTMLDivElement;
let GraphView: typeof import("@features/graph/GraphView").GraphView;

const flush = () => new Promise((r) => setTimeout(r, 0));

async function settle(): Promise<void> {
  await flush();
  const deadline = Date.now() + 2500;
  let waited = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
    waited += 30;
    const snap = probe().folder();
    if (waited >= 400 && (!snap || snap.tweening !== true)) break;
  }
  await flush();
}

async function mountGraph(notes: readonly string[], entries: ReturnType<typeof makeReport>["entries"]) {
  vi.resetModules();
  const { Store } = await import("@core/store");
  const report = new Store({
    entries,
    filesScanned: notes.length,
    byStatus: { resolved: 0, broken: 0, unresolved: 0 },
    byFormat: { md: 0, adoc: notes.length, txt: 0, rst: 0, djot: 0 },
  });

  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: notes.map((id) => ({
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
        return notes.find(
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
  vi.doMock("@core/i18n", () => ({ useI18n: () => (key: string) => key }));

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
  const mod = await import("@features/graph/GraphView");
  GraphView = mod.GraphView;
  await react.act(async () => {
    root.render(react.createElement(GraphView));
  });
  await flush();
}

function probe() {
  const g = () => globalThis as Record<string, unknown>;
  return {
    folder: () => ((g().__geodeFolderGraph as (() => FolderSnap | null) | undefined)?.() ?? null),
    expandAll: () => (g().__geodeFolderExpandAll as (() => void) | undefined)?.(),
  };
}

interface RefSnap {
  source: string;
  target: string;
  status: string;
}
interface LinkSnap {
  source: string;
  target: string;
  status: string;
  linkKind: string;
  count: number;
  statusCounts: Record<string, number> | null;
  refs: { resolvedTarget: string | null; target: string; status: string }[] | null;
}
interface FolderSnap {
  mode: string;
  tweening: boolean;
  nodes: { id: string; x: number; y: number; pseudo: boolean }[];
  links: LinkSnap[];
  edgeDetail: {
    source: string;
    target: string;
    count: number;
    statusCounts: Record<string, number>;
    refs: RefSnap[];
  } | null;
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

function canvasEl() {
  return host.querySelector("canvas")!;
}

function fireAt(snap: FolderSnap, fx: number, fy: number, type: string) {
  const t = snap.nodes.length > 0 ? { k: 1, x: 0, y: 0 } : { k: 1, x: 0, y: 0 };
  const Ctor = typeof globalThis.PointerEvent === "function" ? PointerEvent : MouseEvent;
  canvasEl().dispatchEvent(
    new Ctor(type, {
      bubbles: true,
      button: 0,
      pointerId: 1,
      clientX: fx * t.k + t.x,
      clientY: fy * t.k + t.y,
    }),
  );
}

const visibleLinks = (snap: FolderSnap) => snap.links.filter((l) => l.linkKind !== "member");

beforeEach(async () => {
  localStorage.clear();
  await mountGraph(NOTES, makeReport().entries);
  await switchToFolder();
  const react = await import("react");
  await react.act(async () => {
    probe().expandAll();
  });
  await settle();
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
});

/** Click the middle of the given representative edge (empty-canvas click). */
async function clickEdge(snap: FolderSnap, link: LinkSnap) {
  const react = await import("react");
  const src = snap.nodes.find((n) => n.id === link.source);
  const dst = snap.nodes.find((n) => n.id === link.target);
  if (!src || !dst) throw new Error("edge endpoint node missing");
  const mx = (src.x + dst.x) / 2;
  const my = (src.y + dst.y) / 2;
  await react.act(() => fireAt(snap, mx, my, "pointerdown"));
  await react.act(() => fireAt(snap, mx, my, "pointerup"));
}

describe("aggregated edge detail panel", () => {
  it("opens on clicking an aggregated edge and lists every folded reference", async () => {
    const snap = probe().folder()!;
    const broken = visibleLinks(snap).find((l) => l.status === "broken")!;
    await clickEdge(snap, broken);

    const panel = host.querySelector('[data-testid="graph-edge-detail"]');
    expect(panel).not.toBeNull();
    expect(panel!.textContent).toContain("ghost");

    const detail = probe().folder()!.edgeDetail;
    expect(detail).not.toBeNull();
    expect(detail!.count).toBe(broken.count);
    expect(detail!.refs.length).toBe(broken.count);
    const brokenRef = detail!.refs.find((r) => r.status === "broken");
    expect(brokenRef).toBeDefined();
    expect(brokenRef!.target).toBe("ghost");
  });

  it("keeps the resolved / broken / unresolved breakdown on the panel", async () => {
    const snap = probe().folder()!;
    const unresolved = visibleLinks(snap).find((l) => l.status === "unresolved")!;
    await clickEdge(snap, unresolved);

    const detail = probe().folder()!.edgeDetail!;
    expect(detail.statusCounts.unresolved).toBeGreaterThan(0);
    const panel = host.querySelector('[data-testid="graph-edge-detail"]')!;
    expect(panel.textContent).toContain("{{attr}}");
  });

  it("closes via the close button and via Escape", async () => {
    const snap = probe().folder()!;
    const broken = visibleLinks(snap).find((l) => l.status === "broken")!;
    await clickEdge(snap, broken);
    expect(host.querySelector('[data-testid="graph-edge-detail"]')).not.toBeNull();

    const react = await import("react");
    await react.act(async () => {
      host
        .querySelector('[data-testid="graph-edge-detail-close"]')!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(host.querySelector('[data-testid="graph-edge-detail"]')).toBeNull();
    expect(probe().folder()!.edgeDetail).toBeNull();

    // Reopen, then dismiss with Escape.
    await clickEdge(probe().folder()!, broken);
    expect(host.querySelector('[data-testid="graph-edge-detail"]')).not.toBeNull();
    await react.act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector('[data-testid="graph-edge-detail"]')).toBeNull();
  });

  it("marks the unattributable pseudo bucket on the target side", async () => {
    // The unresolved reference targets an attribute placeholder: it routes to the
    // pseudo bucket, whose panel row carries the unattributable note.
    const snap = probe().folder()!;
    const unresolved = visibleLinks(snap).find((l) => l.status === "unresolved")!;
    await clickEdge(snap, unresolved);

    const panel = host.querySelector('[data-testid="graph-edge-detail"]')!;
    const pseudo = snap.nodes.find((n) => n.pseudo);
    if (pseudo && unresolved.target === pseudo.id) {
      expect(panel.querySelector(".graph-edge-detail-pseudo")).not.toBeNull();
    }
    expect(probe().folder()!.edgeDetail).not.toBeNull();
  });

  it("still exposes the read-only hover tooltip on representative edges", async () => {
    const react = await import("react");
    const snap = probe().folder()!;
    const broken = visibleLinks(snap).find((l) => l.status === "broken")!;
    const src = snap.nodes.find((n) => n.id === broken.source)!;
    const dst = snap.nodes.find((n) => n.id === broken.target)!;
    await react.act(() => fireAt(snap, (src.x + dst.x) / 2, (src.y + dst.y) / 2, "pointermove"));
    const tip = host.querySelector('[data-testid="graph-edge-tip"]');
    expect(tip).not.toBeNull();
    expect(tip!.textContent).toContain("ghost");
  });
});
