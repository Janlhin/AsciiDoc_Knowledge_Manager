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

async function mountGraph(notes: readonly string[], entries: ReturnType<typeof makeReport>["entries"]) {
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
        nodes: notes.map((id) => ({ id, label: id.split("/").pop()!, resolved: true, degree: 1 })),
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

interface FolderSnap {
  mode: string;
  folders: string[];
  docs: string[];
  selected: string | null;
  collapsed: string[];
  rendered: number;
  totalNodes: number;
  capped: boolean;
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

  it("collapse hides a folder's docs while keeping the container; the control is separate from reveal", async () => {
    await switchToFolder();
    const p = probe();
    expect(p.folder()!.docs).toContain("notes/alpha.adoc");

    p.toggle("notes");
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
});
