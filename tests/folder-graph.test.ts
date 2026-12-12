/**
 * Pure-layer tests for the folder-aggregated graph build (folder mode).
 *
 * Covers: cross-folder aggregation counts, three-state edge splitting, pseudo
 * bucket attribution (unresolved != broken), same-folder internal edges, path
 * normalization (./, .., backslash, case, deep dirs), collapse/expand sets,
 * LOD depth boundary, and visible-link splitting.
 */
import { describe, expect, it } from "vitest";
import type { GraphNode } from "@core/types";
import {
  buildFolderGraph,
  folderOfPath,
  normalizePath,
  PSEUDO_FOLDER_ID,
  ROOT_FOLDER_ID,
  selectVisible,
  splitVisibleLinks,
  edgeStyleForStatus,
  type FolderEntry,
} from "@features/graph/folderGraph";

function note(id: string, label = id.split("/").pop() ?? id, degree = 1): GraphNode {
  return { id, label, resolved: true, degree };
}

function entry(sourcePath: string, target: string, status: FolderEntry["status"]): FolderEntry {
  return { sourcePath, target, status };
}

/** Test resolver: exact normalized-path match against the note set (mirrors the
 *  metadata-index resolver the component binds in for real links). */
function resolverFor(notes: GraphNode[]) {
  return (target: string): string | null =>
    notes.find((n) => normalizePath(n.id) === normalizePath(target))?.id ?? null;
}

describe("path normalization", () => {
  it("collapses ./, repeated slashes and trailing slashes", () => {
    expect(normalizePath("./a/./b.adoc")).toBe("a/b.adoc");
    expect(normalizePath("a//b///c.adoc")).toBe("a/b/c.adoc");
    expect(normalizePath("a/b/")).toBe("a/b");
  });

  it("resolves .. segments and clamps them at the vault root", () => {
    expect(normalizePath("a/../b.adoc")).toBe("b.adoc");
    expect(normalizePath("a/b/../../c.adoc")).toBe("c.adoc");
    // popping above the root clamps instead of producing leading ..
    expect(normalizePath("../../etc/x.adoc")).toBe("etc/x.adoc");
  });

  it("treats backslashes as slashes and folds case", () => {
    expect(normalizePath("A\\B\\C.adoc")).toBe("a/b/c.adoc");
    expect(normalizePath("a/B/c.adoc")).toBe(normalizePath("A/b/C.adoc"));
  });

  it("derives the folder key for deep directories and root-level notes", () => {
    expect(folderOfPath("x/y/z/n.adoc")).toBe("x/y/z");
    expect(folderOfPath("n.adoc")).toBe(ROOT_FOLDER_ID);
    expect(folderOfPath("X\\Y\\n.adoc")).toBe("x/y");
  });
});

describe("folder aggregation", () => {
  it("groups cross-folder references into one edge with a summed count", () => {
    const notes = [note("A/a.adoc"), note("B/b.adoc")];
    const entries = [
      entry("A/a.adoc", "B/b.adoc", "resolved"),
      entry("A/a.adoc", "B/b.adoc", "resolved"),
    ];
    const graph = buildFolderGraph(notes, entries, { resolveTarget: resolverFor(notes) });
    expect(graph.links).toHaveLength(1);
    const link = graph.links[0];
    expect(link.source).toBe("a");
    expect(link.target).toBe("b");
    expect(link.status).toBe("resolved");
    expect(link.count).toBe(2);
    expect(link.internal).toBe(false);
  });

  it("splits the same pair by three-state instead of merging into one edge", () => {
    const notes = [note("A/a.adoc"), note("B/b.adoc")];
    const entries = [
      entry("A/a.adoc", "B/b.adoc", "resolved"),
      entry("A/a.adoc", "ghost.adoc", "broken"),
      entry("A/a.adoc", "{undefined-attr}.adoc", "unresolved"),
    ];
    const graph = buildFolderGraph(notes, entries, { resolveTarget: resolverFor(notes) });
    const byStatus = Object.fromEntries(graph.links.map((l) => [l.status, l]));
    expect(Object.keys(byStatus).sort()).toEqual(["broken", "resolved", "unresolved"]);
    expect(byStatus.resolved.target).toBe("b");
    // broken (missing note) and unresolved both land in the pseudo bucket
    expect(byStatus.broken.target).toBe(PSEUDO_FOLDER_ID);
    expect(byStatus.unresolved.target).toBe(PSEUDO_FOLDER_ID);
    for (const link of graph.links) expect(link.count).toBe(1);
  });

  it("routes unresolved attribute / rejected targets to the pseudo bucket, not broken", () => {
    const notes = [note("A/a.adoc")];
    const entries = [
      entry("A/a.adoc", "{undefined-attr}-target.adoc", "unresolved"),
      entry("A/a.adoc", "../escaped/outside.adoc", "unresolved"),
    ];
    const graph = buildFolderGraph(notes, entries);
    expect(graph.links).toHaveLength(1);
    expect(graph.links[0].target).toBe(PSEUDO_FOLDER_ID);
    expect(graph.links[0].status).toBe("unresolved");
    expect(graph.links[0].count).toBe(2);
    const pseudo = graph.folders.get(PSEUDO_FOLDER_ID);
    expect(pseudo?.pseudo).toBe(true);
  });

  it("keeps same-folder references as internal edges", () => {
    const notes = [note("A/a.adoc"), note("A/b.adoc")];
    const entries = [
      entry("A/a.adoc", "A/b.adoc", "resolved"),
      entry("A/b.adoc", "A/a.adoc", "resolved"),
    ];
    const graph = buildFolderGraph(notes, entries, { resolveTarget: resolverFor(notes) });
    expect(graph.links).toHaveLength(1);
    const link = graph.links[0];
    expect(link.internal).toBe(true);
    expect(link.source).toBe("a");
    expect(link.target).toBe("a");
    expect(link.count).toBe(2);
  });

  it("attributes a broken missing-target edge to the pseudo bucket while keeping broken status", () => {
    const notes = [note("A/a.adoc")];
    const entries = [entry("A/a.adoc", "ghost.adoc", "broken")];
    const graph = buildFolderGraph(notes, entries);
    expect(graph.links).toHaveLength(1);
    expect(graph.links[0].status).toBe("broken");
    expect(graph.links[0].target).toBe(PSEUDO_FOLDER_ID);
  });

  it("uses the injected resolver when present, matching against the note set", () => {
    const notes = [note("docs/guide/a.adoc"), note("wiki/b.adoc")];
    const resolver = (target: string, fromPath: string) =>
      fromPath.startsWith("docs/") ? "wiki/b.adoc" : null;
    const entries = [entry("docs/guide/a.adoc", "b.adoc", "resolved")];
    const graph = buildFolderGraph(notes, entries, { resolveTarget: resolver });
    expect(graph.links[0].target).toBe("wiki");
  });

  it("ignores entries whose source is not an indexed note", () => {
    const notes = [note("A/a.adoc")];
    const entries = [entry("Ghost/ghost.adoc", "A/a.adoc", "resolved")];
    const graph = buildFolderGraph(notes, entries);
    expect(graph.links).toHaveLength(0);
  });
});

describe("LOD visibility", () => {
  const notes = [
    note("root-note.adoc"),
    note("F1/f1.adoc"),
    note("F1/G1/g1.adoc"),
    note("F1/G1/H1/h1.adoc"),
  ];

  it("depthCap 1 shows root + top-level folders but hides nested folders", () => {
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    expect([...vis.visibleFolders].sort()).toEqual(["", "f1"]);
    expect([...vis.visibleDocs].sort()).toEqual(["F1/f1.adoc", "root-note.adoc"]);
  });

  it("depthCap 2 descends one more level, hiding only the deepest folder", () => {
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 2 });
    expect([...vis.visibleFolders].sort()).toEqual(["", "f1", "f1/g1"]);
    expect(vis.visibleDocs.has("F1/G1/H1/h1.adoc")).toBe(false);
  });

  it("a collapsed folder hides its child folders and docs but stays visible itself", () => {
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: new Set(["f1"]), depthCap: 3 });
    expect(vis.visibleFolders.has("f1")).toBe(true);
    expect(vis.visibleFolders.has("f1/g1")).toBe(false);
    expect(vis.visibleDocs.has("F1/f1.adoc")).toBe(false);
    expect(vis.visibleDocs.has("F1/G1/g1.adoc")).toBe(false);
  });

  it("splits visible bridge vs internal edges and respects the internal toggle", () => {
    const notes = [note("F1/a.adoc"), note("F1/b.adoc"), note("F2/c.adoc")];
    const rebuilt = buildFolderGraph(
      notes,
      [
        entry("F1/a.adoc", "F2/c.adoc", "resolved"),
        entry("F1/a.adoc", "F1/b.adoc", "resolved"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(rebuilt, { collapsed: new Set(), depthCap: 1 });
    const withInternal = splitVisibleLinks(rebuilt, vis, true);
    const withoutInternal = splitVisibleLinks(rebuilt, vis, false);
    expect(withInternal.bridge).toHaveLength(1);
    expect(withInternal.internal).toHaveLength(1);
    expect(withoutInternal.internal).toHaveLength(0);
  });
});

describe("R1 fixes: pseudo bucket, roll-up, path attribution", () => {
  it("B1: broken + unresolved edges land in a visible pseudo bucket node, not dropped", () => {
    const notes = [note("a/one.adoc"), note("b/two.adoc"), note("c/three.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("a/one.adoc", "b/two.adoc", "resolved"),
        entry("a/one.adoc", "ghost/missing.adoc", "broken"),
        entry("a/one.adoc", "{attr}/x.adoc", "unresolved"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    expect(vis.visibleFolders.has(PSEUDO_FOLDER_ID)).toBe(true);
    const pseudo = graph.folders.get(PSEUDO_FOLDER_ID);
    expect(pseudo?.pseudo).toBe(true);
    expect(pseudo?.docCount).toBe(0);
    expect(pseudo?.childFolders).toHaveLength(0);

    const { bridge } = splitVisibleLinks(graph, vis, true);
    const toPseudo = bridge.filter((l) => l.target === PSEUDO_FOLDER_ID);
    const statuses = toPseudo.map((l) => l.status).sort();
    expect(statuses).toEqual(["broken", "unresolved"]);
    expect(toPseudo.every((l) => l.count === 1)).toBe(true);
  });

  it("B2: hidden deep-folder references roll up to the nearest visible ancestor at cap 1", () => {
    const notes = [note("a/b/x.adoc"), note("c/y.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("a/b/x.adoc", "c/y.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const cap1 = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    expect(cap1.visibleFolders.has("a/b")).toBe(false);
    const rolled = splitVisibleLinks(graph, cap1, true).bridge;
    expect(rolled).toHaveLength(1);
    expect(rolled[0].source).toBe("a"); // a/b rolled up to a
    expect(rolled[0].target).toBe("c");
    expect(rolled[0].count).toBe(1);

    const cap2 = selectVisible(graph, { collapsed: new Set(), depthCap: 2 });
    const deep = splitVisibleLinks(graph, cap2, true).bridge;
    expect(deep[0].source).toBe("a/b");
  });

  it("M1: broken target with an existing folder prefix attaches to that folder; unknown folder stays pseudo", () => {
    const notes = [note("a/a.adoc"), note("b/b.adoc")];
    const graph = buildFolderGraph(notes, [
      entry("a/a.adoc", "b/missing.adoc", "broken"),
      entry("a/a.adoc", "z/missing.adoc", "broken"),
    ]);
    const byTarget = Object.fromEntries(graph.links.map((l) => [l.target, l]));
    expect(byTarget["b"]).toBeDefined();
    expect(byTarget["b"].status).toBe("broken");
    expect(byTarget[PSEUDO_FOLDER_ID]).toBeDefined();
  });

  it("M1b: vault-relative target resolves by direct match even without a resolver", () => {
    const notes = [note("a/one.adoc"), note("b/two.adoc")];
    const graph = buildFolderGraph(notes, [entry("a/one.adoc", "b/two.adoc", "resolved")]);
    expect(graph.links).toHaveLength(1);
    expect(graph.links[0].target).toBe("b");
  });

  it("M2: doc-level detail edges are kept among visible notes", () => {
    const notes = [note("a/one.adoc"), note("a/two.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("a/one.adoc", "a/two.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    const { doc, internal } = splitVisibleLinks(graph, vis, true);
    expect(doc).toHaveLength(1);
    expect(doc[0].source).toBe("a/one.adoc");
    expect(doc[0].target).toBe("a/two.adoc");
    // same-folder reference still also reports as an internal folder edge; the
    // internal self-loop must carry the same folder key on both endpoints.
    expect(internal).toHaveLength(1);
    expect(internal[0].source).toBe("a");
    expect(internal[0].target).toBe("a");
    expect(internal[0].internal).toBe(true);
  });

  it("m2: absolute, UNC and root-anchored targets go to the pseudo bucket", () => {
    const notes = [note("a/one.adoc")];
    const graph = buildFolderGraph(notes, [
      entry("a/one.adoc", "C:/win/x.adoc", "broken"),
      entry("a/one.adoc", "\\\\server\\share\\y.adoc", "broken"),
      entry("a/one.adoc", "/etc/z.adoc", "broken"),
    ]);
    expect(graph.links).toHaveLength(1);
    expect(graph.links[0].target).toBe(PSEUDO_FOLDER_ID);
    expect(graph.links[0].count).toBe(3);
  });
});

describe("R2 fixes: roll-up fallback", () => {
  it("m-3: a roll-up endpoint never stays on an invisible folder (guard-exhausted chain falls back to root)", () => {
    // 66 nested folders: the 64-step guard runs out before reaching the visible
    // top-level ancestor, so the old code could pin a hidden endpoint.
    const depth = 66;
    const segs = Array.from({ length: depth }, (_, i) => `l${String(i + 1).padStart(2, "0")}`);
    const notes = [note(`${segs.join("/")}/n.adoc`)];
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    for (const [folderId, rolled] of vis.rollup) {
      expect(vis.visibleFolders.has(rolled) || rolled === ROOT_FOLDER_ID).toBe(true);
      // a hidden folder's roll-up must not point back at itself
      if (!vis.visibleFolders.has(folderId)) expect(rolled).not.toBe(folderId);
    }
    // leaf's walk exhausts the guard on a hidden ancestor, so it falls back to root
    const leafFolder = segs.join("/");
    expect(vis.rollup.get(leafFolder)).toBe(ROOT_FOLDER_ID);
  });
});

describe("R3 fixes: edge style mapping, attribution, roll-up aggregation", () => {
  it("M2: status maps to the expected dash and tone", () => {
    expect(edgeStyleForStatus("broken")).toEqual({ dash: "dashed", tone: "broken" });
    expect(edgeStyleForStatus("unresolved")).toEqual({ dash: "dotted", tone: "unresolved" });
    expect(edgeStyleForStatus("resolved")).toEqual({ dash: "solid", tone: "neutral" });
    // anchor-missing targets an existing file: neutral solid, like resolved
    expect(edgeStyleForStatus("anchor-missing")).toEqual({ dash: "solid", tone: "neutral" });
  });

  it("m1: anchor-missing target resolves to its real folder, not the pseudo bucket", () => {
    const notes = [note("a/a.adoc"), note("b/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("a/a.adoc", "b/b.adoc", "anchor-missing")],
      { resolveTarget: resolverFor(notes) },
    );
    expect(graph.links).toHaveLength(1);
    expect(graph.links[0].target).toBe("b");
    expect(graph.links[0].target).not.toBe(PSEUDO_FOLDER_ID);
    expect(graph.links[0].status).toBe("anchor-missing");
  });

  it("m3: two hidden deep folders rolling up to the same ancestor merge into one count=2 edge", () => {
    const notes = [note("a/b1/x.adoc"), note("a/b2/x.adoc"), note("c/y.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("a/b1/x.adoc", "c/y.adoc", "resolved"),
        entry("a/b2/x.adoc", "c/y.adoc", "resolved"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    const bridge = splitVisibleLinks(graph, vis, true).bridge;
    expect(bridge).toHaveLength(1);
    expect(bridge[0].source).toBe("a");
    expect(bridge[0].target).toBe("c");
    expect(bridge[0].count).toBe(2);
  });

  it("m4: unknown-folder broken target lands in the pseudo bucket per target, not by key existence", () => {
    const notes = [note("a/a.adoc"), note("b/b.adoc")];
    const graph = buildFolderGraph(notes, [
      entry("a/a.adoc", "b/missing.adoc", "broken"),
      entry("a/a.adoc", "z/missing.adoc", "broken"),
    ]);
    const byTarget = Object.fromEntries(graph.links.map((l) => [l.target, l]));
    // existing folder prefix attaches to b
    expect(byTarget["b"]).toBeDefined();
    expect(byTarget["b"].status).toBe("broken");
    // unknown folder prefix goes to the pseudo bucket specifically
    expect(byTarget[PSEUDO_FOLDER_ID]).toBeDefined();
    expect(byTarget[PSEUDO_FOLDER_ID].count).toBe(1);
  });
});
