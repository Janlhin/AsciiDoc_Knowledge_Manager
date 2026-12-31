// @vitest-environment jsdom
/**
 * Folder-mode graph shell tests.
 *
 * The folder mode is a node-link graph: folders are ordinary circular nodes and
 * unfolding one swaps its children into the same force layout. These tests
 * drive the real Canvas2D `GraphView` (pointer events on real node coordinates,
 * toolbar controls) and assert node sets, representative edges, the +/− badge
 * hit area and the expand/collapse transition. Pure aggregation rules live in
 * `folder-graph.test.ts`.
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
let openFile: ReturnType<typeof vi.fn>;
let reveal: ReturnType<typeof vi.fn>;
let GraphView: typeof import("@features/graph/GraphView").GraphView;

const flush = () => new Promise((r) => setTimeout(r, 0));
/** Wait out the 250 ms rebuild debounce, then any running fold transition, with a
 *  hard cap — polling beats a fixed sleep if the transition duration changes. */
const settle = async () => {
  await flush();
  const deadline = Date.now() + 2500;
  let waited = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
    waited += 30;
    const g = globalThis as Record<string, unknown>;
    const snap = (g.__geodeFolderGraph as (() => { tweening?: boolean } | null) | undefined)?.();
    if (waited >= 400 && (!snap || snap.tweening !== true)) break;
  }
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
          degree: degrees?.get(id) ?? 1,
        })),
        edges: [],
      }),
      getTagMap: () => new Map(),
      getAttachmentMap: () => new Map(),
      resolveByKind: (link: { target: string }) => {
        // wikilinks name notes without their extension; resolve like the app does
        const base = (id: string) => id.split("/").pop()!.replace(/\.(adoc|md|txt)$/, "");
        const hit = notes.find(
          (id) => id === link.target || id.endsWith("/" + link.target) || base(id) === link.target,
        );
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
  // Resolve the hooks lazily: GraphView re-registers them whenever prefs change,
  // so a captured reference would go stale after a depth / toggle setting.
  const g = () => globalThis as Record<string, unknown>;
  return {
    folder: () => ((g().__geodeFolderGraph as (() => FolderSnap | null) | undefined)?.() ?? null),
    toggle: (id: string) => (g().__geodeFolderToggle as ((id: string) => void) | undefined)?.(id),
    select: (id: string) => (g().__geodeFolderSelect as ((id: string) => void) | undefined)?.(id),
    reveal: (id: string) => (g().__geodeFolderReveal as ((id: string) => void) | undefined)?.(id),
    focus: (id: string) => (g().__geodeFolderFocus as ((id: string) => void) | undefined)?.(id),
    collapseAll: () => (g().__geodeFolderCollapseAll as (() => void) | undefined)?.(),
    expandAll: () => (g().__geodeFolderExpandAll as (() => void) | undefined)?.(),
    expandTo: (depth: number) => (g().__geodeFolderExpandTo as ((depth: number) => void) | undefined)?.(depth),
    search: (q: string) => (g().__geodeFolderSearch as ((q: string) => void) | undefined)?.(q),
    contextMenu: (id: string) => (g().__geodeFolderContextMenu as ((id: string) => void) | undefined)?.(id),
    clickNode: (id: string) =>
      (g().__geodeGraphClickNode as ((id: string) => boolean) | undefined)?.(id) ?? false,
  };
}

interface FolderNodeSnap {
  id: string;
  folderId: string | null;
  nodeKind: string;
  pseudo: boolean;
  expanded: boolean;
  docCount: number;
  childCount: number;
  badge: string | null;
  band: string | null;
  x: number;
  y: number;
  r: number;
  toggleX: number | null;
  toggleY: number | null;
  toggleR: number | null;
}

interface RefSnap {
  source: string;
  target: string;
  resolvedTarget: string | null;
  status: string;
}

interface LinkSnap {
  source: string;
  target: string;
  status: string;
  linkKind: string;
  count: number;
  statusCounts: Record<string, number> | null;
  refs: RefSnap[] | null;
}

interface TweenSnap {
  entering: { id: string; fromX: number; fromY: number; toX: number; toY: number }[];
  leaving: string[];
}

interface FolderSnap {
  mode: string;
  folders: string[];
  docs: string[];
  selected: string | null;
  expanded: string[];
  focusRoot: string;
  breadcrumb: { id: string; label: string }[];
  searchQuery: string;
  matched: string[];
  tweening: boolean;
  tweenMs: number;
  tween: TweenSnap | null;
  rendered: number;
  totalNodes: number;
  capped: boolean;
  transform: { k: number; x: number; y: number };
  nodes: FolderNodeSnap[];
  links: LinkSnap[];
  rebuildMs: number | null;
  settleMs: number | null;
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

async function switchToGlobal() {
  const react = await import("react");
  await react.act(async () => {
    host.querySelector('[data-testid="graph-mode-global"]')!.dispatchEvent(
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

const folderNode = (snap: FolderSnap, folderId: string) =>
  snap.nodes.find((n) => n.nodeKind === "folder" && n.folderId === folderId);
const docNode = (snap: FolderSnap, id: string) =>
  snap.nodes.find((n) => n.nodeKind === "doc" && n.id === id);
const renderedIds = (snap: FolderSnap) => new Set(snap.nodes.map((n) => n.id));
const visibleLinks = (snap: FolderSnap) => snap.links.filter((l) => l.linkKind !== "member");
const totalRefs = (snap: FolderSnap) => visibleLinks(snap).reduce((n, l) => n + l.count, 0);

describe("folder-mode graph shell", () => {
  it("stays on the global view by default and exposes no folder probe", () => {
    const p = probe();
    expect(p.folder()).toBeNull();
  });

  it("switches to folder mode: folder nodes only, drawn as circles, no containers", async () => {
    await switchToFolder();
    const p = probe();
    const snap = p.folder();
    expect(snap).not.toBeNull();
    expect(snap!.mode).toBe("folder");
    // folders are nodes (root + notes); folded folders carry no doc nodes
    expect(snap!.folders).toContain("notes");
    expect(snap!.nodes.filter((n) => n.nodeKind === "doc")).toHaveLength(0);
    const notes = folderNode(snap!, "notes")!;
    expect(notes).toBeDefined();
    expect(notes.r).toBeGreaterThan(0);
    expect(notes.expanded).toBe(false);
    // no rectangle / box geometry any more — a circle plus an independent badge
    expect("w" in notes).toBe(false);
    expect("h" in notes).toBe(false);
    expect(notes.toggleX).not.toBeNull();
    expect(notes.toggleR).toBeGreaterThan(0);
    // fully folded view aggregates every reference at folder level
    expect(visibleLinks(snap!).every((l) => l.linkKind !== "doc")).toBe(true);
  });

  it("unfolding a folder swaps its docs into the graph and keeps the folder node", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.toggle("notes");
    });
    const snap = p.folder()!;
    expect(snap.expanded).toContain("notes");
    expect(folderNode(snap, "notes")).toBeDefined();
    expect(docNode(snap, "notes/alpha.adoc")).toBeDefined();
    expect(docNode(snap, "notes/beta.adoc")).toBeDefined();
    // a doc in a still-folded subfolder stays folded into the folder node
    expect(docNode(snap, "notes/deep/gamma.adoc")).toBeUndefined();

    const kinds = visibleLinks(snap).map((l) => l.linkKind);
    expect(kinds).toContain("doc"); // alpha ↔ beta, both visible
    expect(kinds).toContain("doc-folder"); // doc → folded target / pseudo bucket
    // the same references are no longer drawn as a folder-level aggregate
    expect(visibleLinks(snap).some((l) => l.linkKind === "internal")).toBe(false);
  });

  it("folding back returns the docs to the folder node with the counts intact", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const before = p.folder()!;
    const refsBefore = totalRefs(before);

    await react.act(async () => {
      p.toggle("notes");
    });
    const unfolded = p.folder()!;
    expect(totalRefs(unfolded)).toBe(refsBefore);

    await react.act(async () => {
      p.toggle("notes");
    });
    await settle();
    const folded = p.folder()!;
    expect(folded.expanded).not.toContain("notes");
    expect(folded.nodes.filter((n) => n.nodeKind === "doc")).toHaveLength(0);
    // every reference is back on folder edges / the internal loop, still once
    expect(totalRefs(folded)).toBe(refsBefore);
    expect(visibleLinks(folded).some((l) => l.linkKind === "internal")).toBe(true);
  });

  it("the depth cap bounds how deep a folder can be drilled into", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const refsAtTop = totalRefs(p.folder()!);

    // default cap 1: unfolding notes reveals its docs but not the nested folder
    await react.act(async () => {
      p.toggle("notes");
    });
    expect(docNode(p.folder()!, "notes/alpha.adoc")).toBeDefined();
    expect(folderNode(p.folder()!, "notes/deep")).toBeUndefined();

    // choosing depth 3 expands to the 3rd level (folder nodes + their docs)
    const depth = host.querySelector('[data-testid="graph-folder-depth"]') as HTMLSelectElement;
    await react.act(async () => {
      depth.value = "3";
      depth.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(folderNode(p.folder()!, "notes/deep")).toBeDefined();
    expect(docNode(p.folder()!, "notes/deep/gamma.adoc")).toBeDefined();

    // collapsing all hides every nested doc while keeping top-level folders
    await react.act(async () => {
      p.collapseAll();
    });
    const collapsed = p.folder()!;
    expect(collapsed.nodes.filter((n) => n.nodeKind === "doc")).toHaveLength(0);
    expect(folderNode(collapsed, "notes")).toBeDefined();
    expect(totalRefs(collapsed)).toBe(refsAtTop);
  });

  it("M1: a real canvas click on the +/− badge unfolds without revealing the folder", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    let snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;
    expect(notes.toggleX).not.toBeNull();

    await react.act(() => {
      fireAt(snap, notes.toggleX!, notes.toggleY!, "pointerdown");
    });
    await react.act(() => {
      fireAt(snap, notes.toggleX!, notes.toggleY!, "pointerup");
    });

    snap = p.folder()!;
    expect(snap.expanded).toContain("notes");
    expect(docNode(snap, "notes/alpha.adoc")).toBeDefined();
    expect(reveal).not.toHaveBeenCalled();
  });

  it("#271: a real canvas double-click on the node body enters the folder subgraph", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;

    await react.act(() => {
      fireAt(snap, notes.x, notes.y, "dblclick");
    });
    await settle();

    expect(reveal).not.toHaveBeenCalled();
    const focused = p.folder()!;
    expect(focused.focusRoot).toBe("notes");
    expect(focused.breadcrumb.map((b) => b.id)).toEqual(["", "notes"]);
    expect(host.querySelector('[data-testid="graph-folder-breadcrumb"]')).not.toBeNull();
    // the focused directory's own docs are visible, and its nested subfolder is a node
    expect(docNode(focused, "notes/alpha.adoc")).toBeDefined();
    expect(folderNode(focused, "notes/deep")).toBeDefined();
  });

  it("M1: double-clicking the badge itself neither reveals nor folds the folder", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;
    expect(notes.toggleX).not.toBeNull();

    await react.act(() => {
      fireAt(snap, notes.toggleX!, notes.toggleY!, "dblclick");
    });

    expect(reveal).not.toHaveBeenCalled();
    expect(p.folder()!.expanded).not.toContain("notes");
  });

  it("M1: releasing a badge press outside the badge cancels the toggle", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;

    await react.act(() => {
      fireAt(snap, notes.toggleX!, notes.toggleY!, "pointerdown");
    });
    await react.act(() => {
      fireAt(snap, notes.x + notes.r * 4, notes.y + notes.r * 4, "pointerup");
    });

    expect(p.folder()!.expanded).not.toContain("notes");
    expect(reveal).not.toHaveBeenCalled();
  });

  it("M1: the pseudo bucket has no badge and cannot be located or revealed", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const snap = p.folder()!;
    const pseudo = snap.nodes.find((n) => n.pseudo)!;
    expect(pseudo.toggleX).toBeNull();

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

  it("M1/m2: the synthetic root has no badge and ignores the toggle", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    let snap = p.folder()!;
    const rootNode = snap.nodes.find((n) => n.nodeKind === "folder" && n.folderId === "")!;
    expect(rootNode).toBeDefined();
    expect(rootNode.toggleX).toBeNull();

    await react.act(() => {
      fireAt(snap, rootNode.x, rootNode.y, "pointerdown");
    });
    await react.act(() => {
      fireAt(snap, rootNode.x, rootNode.y, "pointerup");
    });
    await react.act(() => {
      p.toggle("");
    });

    snap = p.folder()!;
    expect(snap.expanded).not.toContain("");
    expect(reveal).not.toHaveBeenCalled();
  });

  it("keeps the located folder selected after a trip through global mode", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.select("notes");
    });
    expect(p.folder()!.selected).toBe("notes");
    await switchToGlobal();
    await switchToFolder();
    expect(p.folder()!.selected).toBe("notes");
  });

  it("treats a root note carried over from global mode as a doc", async () => {
    const react = await import("react");
    await react.act(async () => root.unmount());
    host.remove();
    const target = { target: "one.adoc", format: "adoc", status: "resolved" };
    await mountGraph(["root.adoc", "notes/one.adoc"], [
      { ...makeReport().entries[0], ...target, path: "root.adoc" } as ReturnType<typeof makeReport>["entries"][number],
    ]);
    await settle(); // the global build must run first so its nodes are reused
    await switchToFolder();
    const p = probe();
    await react.act(async () => {
      p.toggle("notes");
    });
    expect(visibleLinks(p.folder()!).map((l) => [l.source, l.target, l.linkKind])).toEqual([
      ["root.adoc", "notes/one.adoc", "doc"],
    ]);
  });

  it("M2: visible edges expose status / kind / count for the three-state styling", async () => {
    await switchToFolder();
    const p = probe();
    const snap = p.folder()!;
    const links = visibleLinks(snap);
    expect(links.length).toBeGreaterThan(0);
    // #322: one representative edge per visible endpoint pair; broken/unresolved
    // breakdowns stay intact in statusCounts even when merged under one primary status.
    const pairKey = (l: (typeof links)[number]) => `${l.source}→${l.target}`;
    expect(new Set(links.map(pairKey)).size).toBe(links.length);
    const statuses = links.map((l) => l.status);
    expect(statuses).toContain("resolved");
    expect(links.some((l) => (l.statusCounts?.broken ?? 0) > 0)).toBe(true);
    expect(links.some((l) => (l.statusCounts?.unresolved ?? 0) > 0)).toBe(true);
    for (const l of links) {
      expect(typeof l.linkKind).toBe("string");
      expect(l.count).toBeGreaterThanOrEqual(1);
    }
  });

  it("M2: the internal-links toggle drops the same-folder loop", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    expect(visibleLinks(p.folder()!).some((l) => l.linkKind === "internal")).toBe(true);

    const settingsBtn = host.querySelector('[data-testid="graph-settings-toggle"]')!;
    await react.act(async () => {
      settingsBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const checkbox = host.querySelector('[data-testid="graph-folder-internal"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);
    // React routes checkbox onChange through the click event, like a real click
    await react.act(async () => {
      checkbox.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();

    expect(checkbox.checked).toBe(false);
    expect(visibleLinks(p.folder()!).some((l) => l.linkKind === "internal")).toBe(false);
  });

  it("M4: unfolding runs a short position transition that starts at the folder node", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const before = p.folder()!;
    const hub = folderNode(before, "notes")!;

    await react.act(async () => {
      p.toggle("notes");
    });
    const during = p.folder()!;
    expect(during.tweening).toBe(true);
    // the transition is the user-facing 200–300 ms slide
    expect(during.tweenMs).toBeGreaterThanOrEqual(200);
    expect(during.tweenMs).toBeLessThanOrEqual(300);
    // entering nodes are keyed to the hub: that is where the slide starts from
    const entry = during.tween!.entering.find((e) => e.id === "notes/alpha.adoc")!;
    expect(entry).toBeDefined();
    expect(Math.hypot(entry.fromX - hub.x, entry.fromY - hub.y)).toBeLessThan(1);
    expect(Math.hypot(entry.toX - entry.fromX, entry.toY - entry.fromY)).toBeGreaterThan(25);
    const entering = docNode(during, "notes/alpha.adoc")!;
    expect(Math.hypot(entering.x - hub.x, entering.y - hub.y)).toBeLessThan(40);

    await settle();
    const after = p.folder()!;
    expect(after.tweening).toBe(false);
    const moved = docNode(after, "notes/alpha.adoc")!;
    expect(Math.hypot(moved.x - hub.x, moved.y - hub.y)).toBeGreaterThan(25);
  });

  it("budget: an unfolded 3200-doc folder is sampled; show-all restores every doc", async () => {
    const big = Array.from({ length: 3200 }, (_, i) => `f000/n${String(i).padStart(5, "0")}.adoc`);
    await mountGraph(big, []);
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.toggle("f000");
    });
    let snap = p.folder()!;
    expect(snap.capped).toBe(true);
    // every visible folder node + every visible doc, before sampling
    expect(snap.totalNodes).toBe(big.length + snap.folders.length);
    expect(snap.rendered).toBeLessThanOrEqual(3000);

    const showAllBtn = host.querySelector('[data-testid="graph-show-all"]');
    expect(showAllBtn).not.toBeNull();
    await react.act(async () => {
      showAllBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();

    snap = p.folder()!;
    expect(snap.capped).toBe(false);
    expect(snap.rendered).toBe(snap.totalNodes);
    expect(snap.rendered).toBe(big.length + snap.folders.length);
  });

  it("budget: the sample keeps high-degree docs by identity and drops low-degree ones", async () => {
    const big = Array.from({ length: 3200 }, (_, i) => `f000/n${String(i).padStart(5, "0")}.adoc`);
    const high = big.slice(0, 5);
    const degrees = new Map<string, number>(high.map((id, i) => [id, 100 - i]));
    await mountGraph(big, [], degrees);
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.toggle("f000");
    });
    const snap = p.folder()!;
    const ids = renderedIds(snap);
    for (const id of high) expect(ids.has(id)).toBe(true);
    expect(snap.rendered).toBeLessThan(big.length + 1);
    expect(ids.has(big[3100])).toBe(false);
  });

  it("budget: docs in the located folder are exempt from the sample", async () => {
    const f0 = Array.from({ length: 3190 }, (_, i) => `f0/n${String(i).padStart(5, "0")}.adoc`);
    const f1 = Array.from({ length: 10 }, (_, i) => `f1/n${String(i).padStart(5, "0")}.adoc`);
    await mountGraph([...f0, ...f1], []);
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.toggle("f0");
    });
    await react.act(() => {
      p.select("f1");
    });
    await react.act(async () => {
      p.toggle("f1");
    });
    await settle();

    const ids = renderedIds(p.folder()!);
    for (const id of f1) expect(ids.has(id)).toBe(true);
  });

  it("opening a visible doc node still routes to openFile", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.toggle("notes");
    });
    expect(p.clickNode("notes/alpha.adoc")).toBe(true);
    expect(openFile).toHaveBeenCalledWith("notes/alpha.adoc");
  });

  it("1000-note vault: switching mode and unfolding a folder stay snappy", async () => {
    const folders = ["f00", "f01", "f02", "f03"];
    const notes: string[] = [];
    for (let i = 0; i < 1000; i += 1) {
      notes.push(`${folders[i % folders.length]}/n${String(i).padStart(4, "0")}.adoc`);
    }
    const entries = notes.slice(0, 300).map((id, i) => ({
      path: id,
      sourceLine: 1,
      target: notes[(i * 7) % notes.length].split("/").pop()!,
      kind: "wikilink" as const,
      status: "resolved" as const,
      reason: "missing" as const,
      from: 0,
      to: 3,
    }));
    await mountGraph(notes, entries);

    const t0 = performance.now();
    await switchToFolder();
    const switchMs = Math.round(performance.now() - t0);

    const p = probe();
    const rebuildMs = p.folder()!.rebuildMs ?? 0;
    const t1 = performance.now();
    const react = await import("react");
    await react.act(async () => {
      p.toggle("f00");
    });
    const expandMs = Math.round(performance.now() - t1);
    const expandRebuildMs = p.folder()!.rebuildMs ?? 0;

    const snap = p.folder()!;
    expect(snap.nodes.length).toBeGreaterThan(250);
    // eslint-disable-next-line no-console
    console.log(
      `[folder-graph] 1000 notes switch=${switchMs}ms (rebuild ${rebuildMs}ms) expand=${expandMs}ms (rebuild ${expandRebuildMs}ms)`,
    );
    expect(snap.rebuildMs).not.toBeNull();
    // rebuild marks, not wall clock (the harness deliberately waits): both are
    // ~35–45 ms on this vault, so 600 ms leaves headroom for a loaded CI box.
    expect(rebuildMs).toBeLessThan(600);
    expect(expandRebuildMs).toBeLessThan(600);
  });

  /* ---------- #271: hierarchy, focus, filtering, edge explainability ---------- */

  it("#271: expand-all / collapse-all / expand-to-depth toolbar controls", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const refsAtTop = totalRefs(p.folder()!);

    const expandAll = host.querySelector('[data-testid="graph-folder-expand-all"]')!;
    await react.act(async () => {
      expandAll.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    let snap = p.folder()!;
    expect(docNode(snap, "notes/alpha.adoc")).toBeDefined();
    expect(docNode(snap, "notes/deep/gamma.adoc")).toBeDefined();
    expect(totalRefs(snap)).toBe(refsAtTop);

    const collapseAll = host.querySelector('[data-testid="graph-folder-collapse-all"]')!;
    await react.act(async () => {
      collapseAll.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    snap = p.folder()!;
    expect(snap.nodes.filter((n) => n.nodeKind === "doc")).toHaveLength(0);
    expect(folderNode(snap, "notes")!.expanded).toBe(false);

    await react.act(async () => {
      p.expandTo(2);
    });
    await settle();
    snap = p.folder()!;
    expect(folderNode(snap, "notes/deep")).toBeDefined();
    expect(docNode(snap, "notes/alpha.adoc")).toBeDefined();
    expect(totalRefs(snap)).toBe(refsAtTop);
  });

  it("#271: folder focus + breadcrumb navigation back to the vault root", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();

    await react.act(async () => {
      p.focus("notes/deep");
    });
    await settle();
    let snap = p.folder()!;
    expect(snap.focusRoot).toBe("notes/deep");
    expect(snap.folders).not.toContain("notes");
    expect(docNode(snap, "notes/deep/gamma.adoc")).toBeDefined();
    expect(docNode(snap, "notes/alpha.adoc")).toBeUndefined();
    expect(snap.breadcrumb.map((b) => b.id)).toEqual(["", "notes", "notes/deep"]);

    // breadcrumb root button returns to the whole-vault graph
    const home = host.querySelector('[data-testid="graph-breadcrumb-0"]') as HTMLButtonElement;
    expect(home).not.toBeNull();
    await react.act(async () => {
      home.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    snap = p.folder()!;
    expect(snap.focusRoot).toBe("");
    expect(folderNode(snap, "notes")).toBeDefined();
    expect(host.querySelector('[data-testid="graph-folder-breadcrumb"]')).toBeNull();
  });

  it("#271: empty-folder filter and unattributable pseudo bucket toggle", async () => {
    await mountGraph(["notes/alpha.adoc", "notes/beta.adoc", "docs/a.adoc"], makeReport().entries);
    await switchToFolder();
    const react = await import("react");
    const p = probe();

    const settingsBtn = host.querySelector('[data-testid="graph-settings-toggle"]')!;
    await react.act(async () => {
      settingsBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const hideEmpty = host.querySelector('[data-testid="graph-folder-hide-empty"]') as HTMLInputElement;
    const hidePseudo = host.querySelector('[data-testid="graph-folder-hide-pseudo"]') as HTMLInputElement;
    expect(hideEmpty.checked).toBe(true);
    expect(hidePseudo.checked).toBe(false);
    // no empty directories leak into the visible folder set
    for (const fid of p.folder()!.folders) {
      if (fid === "" || fid === "__unattributable__") continue;
      expect(p.folder()!.nodes.find((n) => n.folderId === fid)!.badge).not.toBe("0 / 0");
    }
    expect(p.folder()!.nodes.some((n) => n.pseudo)).toBe(true);

    await react.act(async () => {
      hidePseudo.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
    const snap = p.folder()!;
    expect(snap.nodes.some((n) => n.pseudo)).toBe(false);
    expect(snap.folders).not.toContain("__unattributable__");
    // pseudo bucket's broken/unresolved references disappear with it, resolved stays
    expect(visibleLinks(snap).some((l) => l.status === "resolved")).toBe(true);
    expect(visibleLinks(snap).some((l) => l.status === "broken" || l.status === "unresolved")).toBe(false);
  });

  it("#271: directory path search highlights matching folders", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.expandAll();
    });
    await settle();
    await react.act(async () => {
      p.search("DEEP");
    });
    const snap = p.folder()!;
    expect(snap.searchQuery).toBe("DEEP");
    expect(snap.matched).toEqual(["notes/deep"]);
    expect(host.querySelector('[data-testid="graph-search-matches"]')).not.toBeNull();
    await react.act(async () => {
      p.search("");
    });
    expect(p.folder()!.matched).toEqual([]);
  });

  it("#271: representative edges carry status breakdown and folded ref details", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.expandAll();
    });
    await settle();
    const links = visibleLinks(p.folder()!);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) {
      expect(l.statusCounts).not.toBeNull();
      expect(l.refs).not.toBeNull();
      expect(Object.values(l.statusCounts!).reduce((a, b) => a + b, 0)).toBe(l.count);
      expect(l.refs!.length).toBe(l.count);
      for (const r of l.refs!) {
        expect(typeof r.source).toBe("string");
        expect(typeof r.target).toBe("string");
        expect(["resolved", "broken", "unresolved", "anchor-missing"]).toContain(r.status);
      }
    }
    const broken = links.find((l) => l.status === "broken")!;
    expect(broken).toBeDefined();
    expect(broken.statusCounts!.broken).toBe(broken.count);
    expect(broken.refs!.some((r) => r.target === "ghost")).toBe(true);
    const resolved = links.find((l) => l.status === "resolved")!;
    expect(resolved.refs!.some((r) => r.source === "notes/alpha.adoc")).toBe(true);

    // legend explicitly states all three edge styles in folder mode
    const legend = host.querySelector('[data-testid="graph-legend-states"]');
    expect(legend).not.toBeNull();
    expect(legend!.querySelector(".graph-legend-resolved-line")).not.toBeNull();
    expect(legend!.querySelector(".graph-legend-broken-line")).not.toBeNull();
    expect(legend!.querySelector(".graph-legend-unresolved-line")).not.toBeNull();
  });

  it("#271: folder labels expose a docs / subdirs badge and directory colour band", async () => {
    await switchToFolder();
    const p = probe();
    const notes = folderNode(p.folder()!, "notes")!;
    expect(notes.badge).toBe("2 / 1");
    expect(notes.band).toMatch(/^hsl\(/);
    const react = await import("react");
    await react.act(async () => {
      p.expandAll();
    });
    await settle();
    expect(folderNode(p.folder()!, "notes/deep")?.badge).toBe("1 / 0");
  });

  it("#271: right-click menu keeps the reveal-in-explorer entry", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(() => {
      p.contextMenu("notes");
    });
    const menu = host.querySelector('[data-testid="graph-context-menu"]');
    expect(menu).not.toBeNull();
    const revealBtn = menu!.querySelector('[data-testid="graph-folder-reveal"]') as HTMLButtonElement;
    expect(revealBtn).not.toBeNull();
    await react.act(async () => {
      revealBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(reveal).toHaveBeenCalledWith("notes");
  });

  it("#271: pointer hover on a representative edge shows the folded refs tooltip", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    await react.act(async () => {
      p.expandAll();
    });
    await settle();
    const snap = p.folder()!;
    const target = visibleLinks(snap).find((l) => l.status === "broken")!;
    const src = snap.nodes.find((n) => n.id === target.source)!;
    const dst = snap.nodes.find((n) => n.id === target.target)!;
    // aggregated edges carry a deterministic bow (edgeBow); aim at the curve,
    // not the straight midpoint, which drifts outside the hit slop on long edges.
    const len = Math.hypot(dst.x - src.x, dst.y - src.y);
    const sign = ((src.id.charCodeAt(0) ?? 0) + (dst.id.charCodeAt(0) ?? 0)) % 2 === 0 ? 1 : -1;
    const bow = len * 0.04 * sign;
    const mx = (src.x + dst.x) / 2 - ((dst.y - src.y) / len) * bow;
    const my = (src.y + dst.y) / 2 + ((dst.x - src.x) / len) * bow;
    await react.act(() => {
      fireAt(snap, mx, my, "pointermove");
    });
    const tip = host.querySelector('[data-testid="graph-edge-tip"]');
    expect(tip).not.toBeNull();
    expect(tip!.textContent).toContain("ghost");
  });
});
