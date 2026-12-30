/**
 * Pure-layer tests for the folder-clustered graph (folder mode).
 *
 * Covers: path normalization, folder attribution of every reference, the
 * node-level LOD (folded → folders only, unfolded → docs + child folders),
 * depth cap / roll-up, and representative edges — one reference becomes exactly
 * one visible edge (doc↔doc, doc↔folder, folder↔folder, same-folder loop).
 */
import { describe, expect, it } from "vitest";
import type { GraphNode } from "@core/types";
import {
  buildFolderGraph,
  buildRepresentativeEdges,
  edgeStyleForStatus,
  expandToDepth,
  folderOfPath,
  folderPathSegments,
  isInFolderSubtree,
  matchingFolders,
  maxFolderDepth,
  normalizePath,
  PSEUDO_FOLDER_ID,
  ROOT_FOLDER_ID,
  selectVisible,
  threeStateCounts,
  type FolderEndpoint,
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

/** Readable endpoint label: `folder:<key>` or the doc path. */
const label = (ep: FolderEndpoint): string => (ep.kind === "doc" ? ep.id : `folder:${ep.key}`);

/** Every folder folded (default view: folder nodes only). */
const allFolded = (graph: ReturnType<typeof buildFolderGraph>): Set<string> =>
  new Set([...graph.folders.keys()].filter((k) => k !== ROOT_FOLDER_ID));

describe("path normalization", () => {
  it("collapses ./, repeated slashes and trailing slashes", () => {
    expect(normalizePath("./a/./b.adoc")).toBe("a/b.adoc");
    expect(normalizePath("a//b///c.adoc")).toBe("a/b/c.adoc");
    expect(normalizePath("a/b/")).toBe("a/b");
  });

  it("resolves .. segments and clamps them at the vault root", () => {
    expect(normalizePath("a/../b.adoc")).toBe("b.adoc");
    expect(normalizePath("a/b/../../c.adoc")).toBe("c.adoc");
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

describe("reference attribution", () => {
  it("resolves targets to their owning folder and keeps the three-state verdict", () => {
    const notes = [note("A/a.adoc"), note("B/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("A/a.adoc", "B/b.adoc", "resolved"),
        entry("A/a.adoc", "ghost.adoc", "broken"),
        entry("A/a.adoc", "{undefined-attr}.adoc", "unresolved"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    expect(graph.refs).toHaveLength(3);
    const [resolved, broken, unresolved] = graph.refs;
    expect(resolved.targetFolder).toBe("b");
    expect(resolved.status).toBe("resolved");
    // missing basename and grammar-level placeholders land in the pseudo bucket
    expect(broken.targetFolder).toBe(PSEUDO_FOLDER_ID);
    expect(broken.status).toBe("broken");
    expect(unresolved.targetFolder).toBe(PSEUDO_FOLDER_ID);
    expect(unresolved.status).toBe("unresolved");
  });

  it("routes unresolved attribute / rejected / absolute targets to the pseudo bucket", () => {
    const notes = [note("A/a.adoc")];
    const graph = buildFolderGraph(notes, [
      entry("A/a.adoc", "{undefined-attr}-target.adoc", "unresolved"),
      entry("A/a.adoc", "../escaped/outside.adoc", "unresolved"),
      entry("A/a.adoc", "C:/win/x.adoc", "broken"),
      entry("A/a.adoc", "\\\\server\\share\\y.adoc", "broken"),
      entry("A/a.adoc", "/etc/z.adoc", "broken"),
    ]);
    expect(graph.refs).toHaveLength(5);
    for (const ref of graph.refs) expect(ref.targetFolder).toBe(PSEUDO_FOLDER_ID);
    expect(graph.folders.get(PSEUDO_FOLDER_ID)?.pseudo).toBe(true);
  });

  it("attaches a broken path target to an existing folder, unknown folder stays pseudo", () => {
    const notes = [note("a/a.adoc"), note("b/b.adoc")];
    const graph = buildFolderGraph(notes, [
      entry("a/a.adoc", "b/missing.adoc", "broken"),
      entry("a/a.adoc", "z/missing.adoc", "broken"),
    ]);
    expect(graph.refs[0].targetFolder).toBe("b");
    expect(graph.refs[0].target).toBeNull();
    expect(graph.refs[1].targetFolder).toBe(PSEUDO_FOLDER_ID);
  });

  it("uses the injected resolver and keeps anchor-missing on the real folder", () => {
    const notes = [note("docs/guide/a.adoc"), note("wiki/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("docs/guide/a.adoc", "b.adoc", "anchor-missing"),
        entry("docs/guide/a.adoc", "c.adoc", "resolved"),
      ],
      {
        resolveTarget: (target) => (target === "b.adoc" ? "wiki/b.adoc" : null),
      },
    );
    expect(graph.refs[0].target).toBe("wiki/b.adoc");
    expect(graph.refs[0].targetFolder).toBe("wiki");
    expect(graph.refs[0].status).toBe("anchor-missing");
    expect(graph.refs[1].targetFolder).toBe(PSEUDO_FOLDER_ID);
  });

  it("ignores references whose source is not an indexed note", () => {
    const notes = [note("A/a.adoc")];
    const graph = buildFolderGraph(notes, [entry("Ghost/ghost.adoc", "A/a.adoc", "resolved")]);
    expect(graph.refs).toHaveLength(0);
  });
});

describe("node-level LOD", () => {
  const notes = [
    note("root-note.adoc"),
    note("F1/f1.adoc"),
    note("F1/G1/g1.adoc"),
    note("F1/G1/H1/h1.adoc"),
  ];

  it("every folder folded: only folder nodes at depth 1 (plus root-level docs)", () => {
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 3 });
    expect([...vis.visibleFolders].sort()).toEqual(["", "f1"]);
    // the synthetic root always shows the notes sitting directly at the vault root
    expect([...vis.visibleDocs]).toEqual(["root-note.adoc"]);
  });

  it("unfolding a folder swaps its docs in and keeps the folder node", () => {
    const graph = buildFolderGraph(notes, []);
    const folded = allFolded(graph);
    folded.delete("f1");
    const vis = selectVisible(graph, { collapsed: folded, depthCap: 3 });
    expect(vis.visibleFolders.has("f1")).toBe(true);
    expect(vis.visibleDocs.has("F1/f1.adoc")).toBe(true);
    // its child folder appears too, but stays folded (no deeper docs)
    expect(vis.visibleFolders.has("f1/g1")).toBe(true);
    expect(vis.visibleDocs.has("F1/G1/g1.adoc")).toBe(false);
    expect(vis.visibleDocs.has("F1/G1/H1/h1.adoc")).toBe(false);
  });

  it("depthCap caps how many folder levels unfold, independent of expansion", () => {
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    expect([...vis.visibleFolders].sort()).toEqual(["", "f1"]);
    expect(vis.visibleDocs.has("F1/G1/g1.adoc")).toBe(false);
  });

  it("a folded folder hides its child folders and docs but stays visible itself", () => {
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 3 });
    expect(vis.visibleFolders.has("f1")).toBe(true);
    expect(vis.visibleFolders.has("f1/g1")).toBe(false);
    expect(vis.visibleDocs.has("F1/f1.adoc")).toBe(false);
  });

  it("a roll-up endpoint never stays on an invisible folder (guard-exhausted chain falls back to root)", () => {
    const depth = 66;
    const segs = Array.from({ length: depth }, (_, i) => `l${String(i + 1).padStart(2, "0")}`);
    const notes = [note(`${segs.join("/")}/n.adoc`)];
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 1 });
    for (const [folderId, rolled] of vis.rollup) {
      expect(vis.visibleFolders.has(rolled) || rolled === ROOT_FOLDER_ID).toBe(true);
      if (!vis.visibleFolders.has(folderId)) expect(rolled).not.toBe(folderId);
    }
    expect(vis.rollup.get(segs.join("/"))).toBe(ROOT_FOLDER_ID);
  });
});

describe("representative edges", () => {
  it("a reference between two visible docs becomes one doc→doc edge", () => {
    const notes = [note("A/a.adoc"), note("B/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("A/a.adoc", "B/b.adoc", "resolved"), entry("A/a.adoc", "B/b.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    expect(edges).toHaveLength(1);
    expect(label(edges[0].source)).toBe("A/a.adoc");
    expect(label(edges[0].target)).toBe("B/b.adoc");
    expect(edges[0].count).toBe(2);
    expect(edges[0].internal).toBe(false);
  });

  it("a folded target folder collapses the edge onto doc→folder, counted once", () => {
    const notes = [note("A/a.adoc"), note("B/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("A/a.adoc", "B/b.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const folded = allFolded(graph);
    folded.delete("a"); // A is unfolded, B stays folded
    const vis = selectVisible(graph, { collapsed: folded, depthCap: 1 });
    expect(vis.visibleDocs.has("A/a.adoc")).toBe(true);
    expect(vis.visibleDocs.has("B/b.adoc")).toBe(false);

    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    expect(edges).toHaveLength(1);
    expect(label(edges[0].source)).toBe("A/a.adoc");
    expect(label(edges[0].target)).toBe("folder:b");
    // one reference, one edge: no parallel doc→doc + folder→folder double count
    expect(edges.reduce((n, e) => n + e.count, 0)).toBe(1);
  });

  it("both folders folded: the same reference becomes folder→folder", () => {
    const notes = [note("A/a.adoc"), note("B/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("A/a.adoc", "B/b.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    expect(edges).toHaveLength(1);
    expect(label(edges[0].source)).toBe("folder:a");
    expect(label(edges[0].target)).toBe("folder:b");
  });

  it("refs rolled up from hidden deep folders merge into one edge with the summed count", () => {
    const notes = [note("a/b1/x.adoc"), note("a/b2/x.adoc"), note("c/y.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("a/b1/x.adoc", "c/y.adoc", "resolved"),
        entry("a/b2/x.adoc", "c/y.adoc", "resolved"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    expect(edges).toHaveLength(1);
    expect(label(edges[0].source)).toBe("folder:a");
    expect(label(edges[0].target)).toBe("folder:c");
    expect(edges[0].count).toBe(2);
  });

  it("documents every reference exactly once across folds (no double counting)", () => {
    const notes = [note("A/a.adoc"), note("A/b.adoc"), note("B/c.adoc"), note("C/d.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("A/a.adoc", "A/b.adoc", "resolved"),
        entry("A/a.adoc", "B/c.adoc", "resolved"),
        entry("A/b.adoc", "C/d.adoc", "broken"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    for (const collapsed of [new Set<string>(), allFolded(graph), new Set(["b"])]) {
      const vis = selectVisible(graph, { collapsed, depthCap: 3 });
      const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
      const total = edges.reduce((n, e) => n + e.count, 0);
      expect(total).toBe(3);
      // every edge is a distinct visible pair
      const keys = edges.map((e) => `${label(e.source)}|${label(e.target)}|${e.status}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it("a same-folder reference folds into an internal loop on the folder, and the toggle drops it", () => {
    const notes = [note("A/a.adoc"), note("A/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("A/a.adoc", "A/b.adoc", "resolved"), entry("A/b.adoc", "A/a.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 1 });
    const withInternal = buildRepresentativeEdges(graph, vis, { showInternal: true });
    expect(withInternal).toHaveLength(1);
    expect(withInternal[0].internal).toBe(true);
    expect(withInternal[0].source).toEqual({ kind: "folder", key: "a" });
    expect(withInternal[0].target).toEqual({ kind: "folder", key: "a" });
    expect(withInternal[0].count).toBe(2);

    const withoutInternal = buildRepresentativeEdges(graph, vis, { showInternal: false });
    expect(withoutInternal).toHaveLength(0);
  });

  it("the same reference switches from folder loop to doc→doc when the folder unfolds", () => {
    const notes = [note("A/a.adoc"), note("A/b.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("A/a.adoc", "A/b.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const folded = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 1 });
    const foldedEdges = buildRepresentativeEdges(graph, folded, { showInternal: true });
    expect(foldedEdges[0].internal).toBe(true);
    expect(foldedEdges[0].count).toBe(1);

    const unfolded = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    const unfoldedEdges = buildRepresentativeEdges(graph, unfolded, { showInternal: true });
    expect(unfoldedEdges).toHaveLength(1);
    expect(label(unfoldedEdges[0].source)).toBe("A/a.adoc");
    expect(label(unfoldedEdges[0].target)).toBe("A/b.adoc");
    expect(unfoldedEdges[0].internal).toBe(false);
    // still one reference, never two
    expect(unfoldedEdges.reduce((n, e) => n + e.count, 0)).toBe(1);
  });

  it("a note pointing at itself counts as a folder loop, not a doc self-loop", () => {
    const notes = [note("A/a.adoc")];
    const graph = buildFolderGraph(
      notes,
      [entry("A/a.adoc", "A/a.adoc", "resolved")],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    expect(edges).toHaveLength(1);
    expect(edges[0].internal).toBe(true);
    expect(edges[0].source).toEqual({ kind: "folder", key: "a" });
  });

  it("keeps three-state breakdowns on one primary representative edge per endpoint pair (#322)", () => {
    const notes = [note("a/one.adoc"), note("b/two.adoc"), note("c/three.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("a/one.adoc", "b/two.adoc", "resolved"),
        entry("a/one.adoc", "ghost/missing.adoc", "broken"),
        entry("a/one.adoc", "{attr}/x.adoc", "unresolved"),
        entry("a/one.adoc", "c/three.adoc", "anchor-missing"),
      ],
      { resolveTarget: resolverFor(notes) },
    );
    const vis = selectVisible(graph, { collapsed: allFolded(graph), depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    const pairKeys = edges.map((e) => `${e.source.kind}:${e.source.kind === "folder" ? e.source.key : e.source.id}→${e.target.kind}:${e.target.kind === "folder" ? e.target.key : e.target.id}`);
    expect(new Set(pairKeys).size).toBe(pairKeys.length);
    const statuses = edges.map((e) => e.status).sort();
    expect(statuses).toEqual(["anchor-missing", "resolved", "unresolved"]);

    const toPseudo = edges.filter(
      (e) => e.target.kind === "folder" && e.target.key === PSEUDO_FOLDER_ID,
    );
    expect(toPseudo).toHaveLength(1);
    expect(toPseudo[0].status).toBe("unresolved");
    expect(toPseudo[0].statusCounts.broken).toBe(1);
    expect(toPseudo[0].statusCounts.unresolved).toBe(1);
    // pseudo bucket joins the visible set exactly when it carries a reference
    expect(vis.visibleFolders.has(PSEUDO_FOLDER_ID)).toBe(true);
  });

  it("hides the pseudo bucket when nothing points into it", () => {
    const notes = [note("a/one.adoc")];
    const graph = buildFolderGraph(notes, []);
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    expect(vis.visibleFolders.has(PSEUDO_FOLDER_ID)).toBe(false);
  });
});

describe("edge style mapping", () => {
  it("maps each verdict to the expected dash and tone", () => {
    expect(edgeStyleForStatus("broken")).toEqual({ dash: "dashed", tone: "broken" });
    expect(edgeStyleForStatus("unresolved")).toEqual({ dash: "dotted", tone: "unresolved" });
    expect(edgeStyleForStatus("resolved")).toEqual({ dash: "solid", tone: "neutral" });
    expect(edgeStyleForStatus("anchor-missing")).toEqual({ dash: "solid", tone: "neutral" });
  });
});

describe("#271 hierarchy, focus and explanation", () => {
  const notes = [
    note("a/one.adoc"),
    note("a/b/two.adoc"),
    note("a/b/c/three.adoc"),
    note("d/four.adoc"),
  ];
  const entries = [
    entry("a/one.adoc", "d/four.adoc", "resolved"),
    entry("a/one.adoc", "ghost/missing.adoc", "broken"),
    entry("a/one.adoc", "{{attr}}", "unresolved"),
    entry("a/b/two.adoc", "a/b/c/three.adoc", "anchor-missing"),
    entry("a/b/two.adoc", "a/b/c/three.adoc", "resolved"),
  ];
  const graph = buildFolderGraph(notes, entries, { resolveTarget: resolverFor(notes) });

  it("expandToDepth / maxFolderDepth drive collapse-all, expand-to-N and expand-all", () => {
    expect(maxFolderDepth(graph)).toBe(3);
    expect(expandToDepth(graph, 0)).toEqual(new Set());
    expect(expandToDepth(graph, 1)).toEqual(new Set(["a", "d"]));
    expect(expandToDepth(graph, 2)).toEqual(new Set(["a", "a/b", "d"]));
    expect(expandToDepth(graph, 4)).toEqual(new Set(["a", "a/b", "a/b/c", "d"]));
    expect(expandToDepth(graph, 4, "a")).toEqual(new Set(["a", "a/b", "a/b/c"]));
    expect(expandToDepth(graph, 0, "a")).toEqual(new Set());
    expect(maxFolderDepth(graph, "a")).toBe(2);
  });

  it("folderPathSegments and matchingFolders support breadcrumbs and path search", () => {
    expect(folderPathSegments(graph, "a/b/c")).toEqual([
      { id: ROOT_FOLDER_ID, label: "Root" },
      { id: "a", label: "a" },
      { id: "a/b", label: "b" },
      { id: "a/b/c", label: "c" },
    ]);
    expect([...matchingFolders(graph, "A/B")].sort()).toEqual(["a/b", "a/b/c"]);
    expect([...matchingFolders(graph, "a/b/c")]).toEqual(["a/b/c"]);
    expect(matchingFolders(graph, "four").size).toBe(0); // searches directory paths, not note names
    expect(matchingFolders(graph, "").size).toBe(0);
    expect(isInFolderSubtree("a/b/c", "a")).toBe(true);
    expect(isInFolderSubtree("d", "a")).toBe(false);
  });

  it("focusRoot scopes the visible subtree and rolls outside refs up to that root", () => {
    const vis = selectVisible(graph, {
      collapsed: new Set(),
      depthCap: 3,
      focusRoot: "a/b",
    });
    expect(vis.focusRoot).toBe("a/b");
    expect([...vis.visibleFolders].sort()).toEqual(["a/b", "a/b/c"]);
    expect(vis.visibleDocs.has("a/b/two.adoc")).toBe(true);
    expect(vis.visibleDocs.has("a/one.adoc")).toBe(false);
    expect(vis.rollup.get("d")).toBe("a/b");
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    // the link from a/one.adoc → d/four.adoc now attaches to the focused root
    expect(edges.some((e) => e.source.kind === "folder" && e.source.key === "a/b" && e.status === "resolved")).toBe(true);
  });

  it("hideEmptyFolders drops directories with no notes in their subtree", () => {
    const sparse = buildFolderGraph([note("a/b/one.adoc")], []);
    // simulate empty directories present in the folder tree (no notes anywhere below)
    sparse.folders.get(ROOT_FOLDER_ID)!.childFolders.push("empty");
    sparse.folders.set("empty", {
      id: "empty",
      label: "empty",
      depth: 1,
      parent: ROOT_FOLDER_ID,
      childFolders: ["empty/nested"],
      docs: [],
      docCount: 0,
      pseudo: false,
    });
    sparse.folders.set("empty/nested", {
      id: "empty/nested",
      label: "nested",
      depth: 2,
      parent: "empty",
      childFolders: [],
      docs: [],
      docCount: 0,
      pseudo: false,
    });
    const all = selectVisible(sparse, { collapsed: new Set(), depthCap: 4 });
    expect(all.visibleFolders.has("empty")).toBe(true);
    expect(all.visibleFolders.has("empty/nested")).toBe(true);

    const vis = selectVisible(sparse, {
      collapsed: new Set(),
      depthCap: 4,
      hideEmptyFolders: true,
    });
    expect(vis.visibleFolders.has("empty")).toBe(false);
    expect(vis.visibleFolders.has("empty/nested")).toBe(false);
    expect(vis.visibleFolders.has("a")).toBe(true);
    expect(vis.visibleFolders.has("a/b")).toBe(true);
  });

  it("hidePseudo drops unattributable refs instead of re-attributing them to root", () => {
    const vis = selectVisible(graph, {
      collapsed: new Set(),
      depthCap: 1,
      hidePseudo: true,
    });
    expect(vis.visibleFolders.has(PSEUDO_FOLDER_ID)).toBe(false);
    const statuses = buildRepresentativeEdges(graph, vis, { showInternal: true }).map((e) => e.status);
    expect(statuses).not.toContain("broken");
    expect(statuses).not.toContain("unresolved");
  });

  it("representative edges carry statusCounts and source → target ref details", () => {
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 3 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    // #322: broken and unresolved refs from the same doc into the unattributable
    // pseudo bucket merge into one edge (unresolved primary) with exact breakdown.
    const merged = edges.find(
      (e) => e.source.kind === "doc" && e.source.id === "a/one.adoc" && e.target.kind === "folder" && e.target.key === PSEUDO_FOLDER_ID,
    )!;
    expect(merged).toBeDefined();
    expect(merged.status).toBe("unresolved");
    expect(merged.count).toBe(2);
    expect(merged.statusCounts).toEqual({
      resolved: 0,
      "anchor-missing": 0,
      broken: 1,
      unresolved: 1,
    });
    expect(merged.refs).toEqual([
      { source: "a/one.adoc", target: "ghost/missing.adoc", resolvedTarget: null, status: "broken" },
      { source: "a/one.adoc", target: "{{attr}}", resolvedTarget: null, status: "unresolved" },
    ]);
    expect(threeStateCounts(merged.statusCounts)).toEqual({ effective: 0, broken: 1, unresolved: 1 });

    const resolved = edges.find(
      (e) => e.status === "resolved" && e.refs.some((r) => r.source === "a/b/two.adoc"),
    )!;
    expect(resolved.refs.some((r) => r.target === "a/b/c/three.adoc")).toBe(true);
    for (const e of edges) {
      expect(Object.values(e.statusCounts).reduce((a, b) => a + b, 0)).toBe(e.count);
      expect(e.refs).toHaveLength(e.count);
    }
  });
});
