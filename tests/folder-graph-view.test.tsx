// @vitest-environment jsdom
/**
 * Folder-mode graph shell tests: the toolbar switch, single-click locate,
 * double-click reveal, collapse control and doc open path are exercised on the
 * real Canvas2D `GraphView` against a stubbed app context. Pure aggregation
 * rules live in `folder-graph.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { PSEUDO_FOLDER_ID } from "@features/graph/folderGraph";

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
    byFormat: { md: 0, adoc: NOTES.length, txt: 0 },
  };
}

let root: Root;
let host: HTMLDivElement;
let openFile: ReturnType<typeof vi.fn>;
let reveal: ReturnType<typeof vi.fn>;
let GraphView: typeof import("@features/graph/GraphView").GraphView;

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  await flush();
  await new Promise((r) => setTimeout(r, 300));
  await flush();
};

async function mountGraph(
  notes: readonly string[],
  entries: ReturnType<typeof makeReport>["entries"],
  degrees?: ReadonlyMap<string, number>,
) {
  vi.resetModules();
  openFile = vi.fn();
  reveal = vi.fn();

  const { Store } = await import("@core/store");
  const report = new Store({
    entries,
    filesScanned: notes.length,
    byStatus: { resolved: 0, broken: 0, unresolved: 0 },
    byFormat: { md: 0, adoc: notes.length, txt: 0 },
  });

  const fakeApp = {
    metadata: {
      revision: new Store(0),
      getGraph: () => ({
        nodes: notes.map((id) => ({
          id,
          label: id.split("/").pop()!,
          resolved: true,
          degree: degrees?.get(id) ?? 1,
        })),
        edges: [],
      }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: (link: { target: string }) => {
        const hit = notes.find((id) => id === link.target || id.endsWith("/" + link.target));
        return hit ?? null;
      },
    },
    workspace: {
      lastActiveFile: new Store<string | null>(null),
      referenceReport: report,
      openLocalGraphRequest: new Store(false),
      openFile,
      requestSearch: vi.fn(),
      getActiveFile: () => null,
      openGpuGraph: vi.fn(),
      requestRevealInExplorer: reveal,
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

beforeEach(async () => {
  // graph prefs persist to localStorage; clear it so a prior test's show-all
  // toggle does not leak into this mount's render budget.
  localStorage.clear();
  await mountGraph(NOTES, makeReport().entries);
});

afterEach(async () => {
  const react = await import("react");
  await react.act(async () => {
    root.unmount();
  });
  host.remove();
});

function probe() {
  const g = globalThis as Record<string, unknown>;
  return {
    folder: g.__geodeFolderGraph as () => FolderSnap | null,
    toggle: g.__geodeFolderToggle as (id: string) => void,
    select: g.__geodeFolderSelect as (id: string) => void,
    reveal: g.__geodeFolderReveal as (id: string) => void,
    clickNode: g.__geodeGraphClickNode as (id: string) => boolean,
  };
}

interface FolderNodeSnap {
  id: string;
  folderId: string | null;
  nodeKind: string;
  pseudo: boolean;
  x: number;
  y: number;
  w: number | null;
  h: number | null;
  chevX: number | null;
  chevY: number | null;
}

interface LinkSnap {
  source: string;
  target: string;
  status: string;
  linkKind: string;
  count: number;
}

interface FolderSnap {
  mode: string;
  folders: string[];
  docs: string[];
  selected: string | null;
  collapsed: string[];
  rendered: number;
  totalNodes: number;
  capped: boolean;
  transform: { k: number; x: number; y: number };
  nodes: FolderNodeSnap[];
  links: LinkSnap[];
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

/** Dispatch a mouse/pointer event at graph-space coordinates through the real
 *  canvas listeners. Pointer events use the jsdom-provided PointerEvent; the
 *  handlers only read button/clientX/clientY and wrap pointer capture in try/catch. */
function fireAt(snap: FolderSnap, fx: number, fy: number, type: string) {
  const t = snap.transform;
  const Ctor =
    type.startsWith("pointer") && typeof globalThis.PointerEvent === "function"
      ? PointerEvent
      : MouseEvent;
  const ev = new Ctor(type, {
    bubbles: true,
    button: 0,
    clientX: fx * t.k + t.x,
    clientY: fy * t.k + t.y,
  });
  canvasEl().dispatchEvent(ev);
}

const nodeById = (snap: FolderSnap, id: string) => snap.nodes.find((n) => n.id === id);
const folderNode = (snap: FolderSnap, folderId: string) =>
  snap.nodes.find((n) => n.nodeKind === "folder" && n.folderId === folderId);
const renderedIds = (snap: FolderSnap) => new Set(snap.nodes.map((n) => n.id));

describe("folder-mode graph shell", () => {
  it("stays on the global view by default and exposes no folder probe", () => {
    const p = probe();
    expect(p.folder()).toBeNull();
  });

  it("switches to folder mode and lists folders and their docs", async () => {
    const btn = host.querySelector('[data-testid="graph-mode-folder"]');
    expect(btn).not.toBeNull();
    await switchToFolder();

    const p = probe();
    const snap = p.folder();
    expect(snap).not.toBeNull();
    expect(snap!.mode).toBe("folder");
    expect(snap!.folders).toContain("notes");
    expect(snap!.docs).toContain("notes/alpha.adoc");
    expect(snap!.docs).toContain("notes/beta.adoc");
    // depth cap 1: the deeper folder and its doc stay hidden by the LOD pass
    expect(snap!.folders).not.toContain("notes/deep");
    expect(snap!.docs).not.toContain("notes/deep/gamma.adoc");
  });

  it("single-click locates a folder without opening a note", async () => {
    await switchToFolder();
    const p = probe();
    p.select("notes");
    expect(p.folder()!.selected).toBe("notes");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("double-click reveals the folder in the explorer and does not open a note", async () => {
    await switchToFolder();
    const p = probe();
    p.reveal("notes");
    expect(reveal).toHaveBeenCalledWith("notes");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("pseudo bucket appears for unattributable references but cannot be located or revealed", async () => {
    await switchToFolder();
    const p = probe();
    const snap = p.folder()!;
    expect(snap.folders).toContain(PSEUDO_FOLDER_ID);

    p.select(PSEUDO_FOLDER_ID);
    expect(p.folder()!.selected).toBeNull();

    p.reveal(PSEUDO_FOLDER_ID);
    expect(reveal).not.toHaveBeenCalledWith(PSEUDO_FOLDER_ID);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("M1: a real canvas click on the chevron toggles collapse and does not reveal", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    let snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;
    expect(notes.chevX).not.toBeNull();

    await react.act(() => {
      fireAt(snap, notes.chevX!, notes.chevY!, "pointerdown");
    });
    await react.act(() => {
      fireAt(snap, notes.chevX!, notes.chevY!, "pointerup");
    });

    snap = p.folder()!;
    expect(snap.collapsed).toContain("notes");
    expect(reveal).not.toHaveBeenCalled();
  });

  it("M1: a real canvas double-click on a folder body reveals without collapsing", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    let snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;

    await react.act(() => {
      fireAt(snap, notes.x, notes.y, "dblclick");
    });

    expect(reveal).toHaveBeenCalledWith("notes");
    snap = p.folder()!;
    expect(snap.collapsed).not.toContain("notes");
  });

  it("M1: real canvas events on the pseudo bucket neither locate nor reveal it", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const snap = p.folder()!;
    const pseudo = snap.nodes.find((n) => n.pseudo)!;
    expect(pseudo).toBeDefined();

    await react.act(() => {
      fireAt(snap, pseudo.x, pseudo.y, "pointerdown");
    });
    await react.act(() => {
      fireAt(snap, pseudo.x, pseudo.y, "pointerup");
    });
    await react.act(() => {
      fireAt(snap, pseudo.x, pseudo.y, "dblclick");
    });

    expect(p.folder()!.selected).toBeNull();
    expect(reveal).not.toHaveBeenCalled();
  });

  it("M1/m2: the synthetic root ignores collapse; toggleFolder(\"\") and chevron hit both refuse", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    let snap = p.folder()!;
    const root = snap.nodes.find((n) => n.nodeKind === "folder" && n.folderId === "")!;
    expect(root).toBeDefined();

    await react.act(() => {
      fireAt(snap, root.x, root.y, "pointerdown");
    });
    await react.act(() => {
      fireAt(snap, root.x, root.y, "pointerup");
    });
    await react.act(() => {
      p.toggle("");
    });

    snap = p.folder()!;
    expect(snap.collapsed).not.toContain("");
    expect(reveal).not.toHaveBeenCalled();
  });

  it("M2: the link snapshot exposes status / kind / count for every visible edge", async () => {
    await switchToFolder();
    const p = probe();
    const snap = p.folder()!;
    expect(snap.links.length).toBeGreaterThan(0);

    const byStatus = (snap.links ?? []).map((l) => l.status);
    expect(byStatus).toContain("resolved");
    expect(byStatus).toContain("broken");
    expect(byStatus).toContain("unresolved");

    // every snapshot entry carries the kind and count fields used by the drawer
    for (const l of snap.links) {
      expect(typeof l.linkKind).toBe("string");
      expect(l.count).toBeGreaterThanOrEqual(1);
    }
  });

  it("collapse hides a folder's docs while keeping the container; the control is separate from reveal", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    expect(p.folder()!.docs).toContain("notes/alpha.adoc");

    await react.act(() => {
      p.toggle("notes");
    });
    await settle();

    const after = p.folder()!;
    expect(after.collapsed).toContain("notes");
    expect(after.folders).toContain("notes");
    expect(after.docs).not.toContain("notes/alpha.adoc");
    // the collapse control must not trigger a reveal
    expect(reveal).not.toHaveBeenCalled();
  });

  it("raising the folder depth reveals the deeper subtree's doc", async () => {
    await switchToFolder();
    const p = probe();
    expect(p.folder()!.docs).not.toContain("notes/deep/gamma.adoc");

    const react = await import("react");
    const depth = host.querySelector('[data-testid="graph-folder-depth"]') as HTMLSelectElement;
    await react.act(async () => {
      depth.value = "3";
      depth.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();

    const after = p.folder()!;
    expect(after.folders).toContain("notes/deep");
    expect(after.docs).toContain("notes/deep/gamma.adoc");
  });

  it("opening a visible doc node still routes to openFile", async () => {
    await switchToFolder();
    const p = probe();
    expect(p.clickNode("notes/alpha.adoc")).toBe(true);
    expect(openFile).toHaveBeenCalledWith("notes/alpha.adoc");
  });

  it("M-1: over-budget docs are sampled to the render budget; show-all restores them", async () => {
    const big = Array.from({ length: 3200 }, (_, i) => `f000/n${String(i).padStart(5, "0")}.adoc`);
    await mountGraph(big, []);
    await switchToFolder();
    const p = probe();
    let snap = p.folder()!;
    expect(snap.capped).toBe(true);
    // two folder containers (root + f000) plus every visible doc
    expect(snap.totalNodes).toBe(big.length + 2);
    expect(snap.rendered).toBeLessThanOrEqual(3000);

    const showAllBtn = host.querySelector('[data-testid="graph-show-all"]');
    expect(showAllBtn).not.toBeNull();
    const react = await import("react");
    await react.act(async () => {
      showAllBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();

    snap = p.folder()!;
    expect(snap.capped).toBe(false);
    expect(snap.rendered).toBe(big.length + 2);
  });

  it("M3: degree-sampled retention keeps high-degree docs by identity and drops low-degree ones", async () => {
    const big = Array.from({ length: 3200 }, (_, i) => `f000/n${String(i).padStart(5, "0")}.adoc`);
    const high = big.slice(0, 5);
    const degrees = new Map<string, number>(high.map((id, i) => [id, 100 - i]));
    await mountGraph(big, [], degrees);
    await switchToFolder();
    const p = probe();
    const snap = p.folder()!;
    const ids = renderedIds(snap);

    // high-degree docs are retained by identity, not merely by count
    for (const id of high) expect(ids.has(id)).toBe(true);
    // low-degree docs are dropped (the sample is actually capped)
    expect(snap.rendered).toBeLessThan(big.length + 2);
    expect(ids.has(big[3100])).toBe(false);
  });

  it("M3: docs in the currently located folder are exempt from the sample and all render", async () => {
    const f0 = Array.from({ length: 3190 }, (_, i) => `f0/n${String(i).padStart(5, "0")}.adoc`);
    const f1 = Array.from({ length: 10 }, (_, i) => `f1/n${String(i).padStart(5, "0")}.adoc`);
    const notes = [...f0, ...f1];
    await mountGraph(notes, []);
    await switchToFolder();
    const react = await import("react");
    const p = probe();

    await react.act(() => {
      p.select("f1");
    });
    // force a rebuild so the exemption reads the located folder
    const depth = host.querySelector('[data-testid="graph-folder-depth"]') as HTMLSelectElement;
    await react.act(async () => {
      depth.value = "2";
      depth.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();

    const snap = p.folder()!;
    const ids = renderedIds(snap);
    for (const id of f1) expect(ids.has(id)).toBe(true);
  });
});
