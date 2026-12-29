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
  status: string;
  linkKind: string;
  count: number;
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

    // default cap 1: unfolding notes reveals its docs but not the nested folder
    await react.act(async () => {
      p.toggle("notes");
    });
    expect(docNode(p.folder()!, "notes/alpha.adoc")).toBeDefined();
    expect(folderNode(p.folder()!, "notes/deep")).toBeUndefined();

    // raising the cap to 3 lets the nested folder node appear, still folded
    const depth = host.querySelector('[data-testid="graph-folder-depth"]') as HTMLSelectElement;
    await react.act(async () => {
      depth.value = "3";
      depth.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(folderNode(p.folder()!, "notes/deep")).toBeDefined();
    expect(docNode(p.folder()!, "notes/deep/gamma.adoc")).toBeUndefined();

    // unfolding the nested folder swaps in its doc
    await react.act(async () => {
      p.toggle("notes/deep");
    });
    const snap = p.folder()!;
    expect(docNode(snap, "notes/deep/gamma.adoc")).toBeDefined();
    expect(docNode(snap, "notes/alpha.adoc")).toBeDefined();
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

  it("M1: a real canvas double-click on the node body reveals without unfolding", async () => {
    await switchToFolder();
    const react = await import("react");
    const p = probe();
    const snap = p.folder()!;
    const notes = folderNode(snap, "notes")!;

    await react.act(() => {
      fireAt(snap, notes.x, notes.y, "dblclick");
    });

    expect(reveal).toHaveBeenCalledWith("notes");
    expect(p.folder()!.expanded).not.toContain("notes");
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
    const statuses = links.map((l) => l.status);
    expect(statuses).toContain("resolved");
    expect(statuses).toContain("broken");
    expect(statuses).toContain("unresolved");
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
});
