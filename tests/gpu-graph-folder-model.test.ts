/**
 * T-063 phase-3 — GPU folder-mode adapter tests.
 *
 * Pure (no DOM / WebGL): feeds hand-built notes + three-state entries through
 * `buildGpuFolderGraph` and checks folder super-node metadata, representative
 * edge classification, broken/unresolved routing, internal loops and the
 * namespaced non-openable folder ids.
 */
import { describe, expect, it } from "vitest";
import type { GraphNode } from "@core/types";
import {
  buildGpuFolderGraph,
  FOLDER_NODE_PREFIX,
  folderEntriesFromGraphEdges,
  folderKeyOfNodeId,
} from "@features/graph/gpu/folderModel";
import { isNoteNodeId } from "@features/graph/gpu/model";

const NOTES: GraphNode[] = [
  { id: "proj/a.adoc", label: "a", resolved: true, degree: 2 },
  { id: "proj/b.adoc", label: "b", resolved: true, degree: 1 },
  { id: "docs/c.adoc", label: "c", resolved: true, degree: 1 },
  { id: "unresolved:ghost", label: "ghost", resolved: false, degree: 1 },
];

const ENTRIES = [
  { sourcePath: "proj/a.adoc", target: "proj/b.adoc", status: "resolved" as const },
  { sourcePath: "proj/a.adoc", target: "docs/c.adoc", status: "resolved" as const },
  { sourcePath: "proj/b.adoc", target: "missing.adoc", status: "broken" as const },
  { sourcePath: "docs/c.adoc", target: "weird target", status: "unresolved" as const },
];

function build(over: Partial<Parameters<typeof buildGpuFolderGraph>[0]> = {}) {
  return buildGpuFolderGraph({
    notes: NOTES,
    entries: ENTRIES,
    collapsed: new Set<string>(),
    depthCap: 1,
    showInternal: true,
    hidePseudo: false,
    hideEmptyFolders: true,
    ...over,
  });
}

describe("gpu folder model adapter", () => {
  it("namespaces folder super-nodes and drops unresolved ghost notes", () => {
    const { graph, folderNodeIndex, docIds } = build();
    const folderNodes = graph.nodes.filter((n) => n.folderId !== undefined);
    expect(folderNodes.length).toBeGreaterThan(0);
    for (const n of folderNodes) {
      expect(n.id.startsWith(FOLDER_NODE_PREFIX)).toBe(true);
      expect(isNoteNodeId(n.id)).toBe(false);
    }
    expect(docIds.has("unresolved:ghost")).toBe(false);
    expect(graph.nodes.some((n) => n.id === "unresolved:ghost")).toBe(false);
    expect(folderNodeIndex.size).toBe(folderNodes.length);
  });

  it("attaches doc count and child-folder metadata to folder nodes", () => {
    const { graph } = build();
    const proj = graph.nodes.find((n) => folderKeyOfNodeId(n.id) === "proj");
    expect(proj).toBeDefined();
    expect(proj?.docCount).toBe(2);
    expect(proj?.childFolders).toBe(0);
    expect(proj?.pseudo).toBe(false);
  });

  it("classifies representative edges by kind, status and arrow direction", () => {
    const { graph } = build();
    const kinds = graph.edges.map((e) => e.edgeKind);
    expect(kinds).toContain("doc-folder");
    // With folders expanded, same-folder references stay plain doc edges.
    expect(graph.edges.some((e) => e.edgeKind === "doc")).toBe(true);
    const broken = graph.edges.find((e) => e.broken);
    expect(broken).toBeDefined();
    expect(broken?.status).toBe("broken");
    for (const e of graph.edges) {
      expect(typeof e.count).toBe("number");
      expect(e.count).toBeGreaterThanOrEqual(1);
      if (!e.internal) expect(e.arrowDir).toBe(1);
      else expect(e.arrowDir).toBe(0);
    }
  });

  it("honours the collapsed set: a folded folder hides its docs and rolls up to an internal loop", () => {
    const open = build();
    const folded = build({ collapsed: new Set(["proj"]) });
    expect(folded.docIds.has("proj/a.adoc")).toBe(false);
    expect(folded.docIds.has("proj/b.adoc")).toBe(false);
    // Folding proj rolls its references onto the proj super-node; the internal
    // same-folder reference becomes a folder-folder loop.
    expect(folded.graph.edges.some((e) => e.internal === true)).toBe(true);
    expect(folded.graph.edges.length).toBeLessThanOrEqual(open.graph.edges.length);
  });

  it("derives neutral fallback entries from plain graph edges", () => {
    const entries = folderEntriesFromGraphEdges([
      { source: "proj/a.adoc", target: "docs/c.adoc" },
      { source: "proj/b.adoc", target: "ghost", kind: "broken" },
      { source: "unresolved:x", target: "docs/c.adoc" },
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0].status).toBe("resolved");
    expect(entries[1].status).toBe("broken");
  });

  it("is deterministic for identical inputs", () => {
    const first = build();
    const second = build();
    expect(first.graph.nodes.map((n) => n.id)).toEqual(second.graph.nodes.map((n) => n.id));
    expect(first.graph.edges.map((e) => `${e.source}>${e.target}:${e.status}`)).toEqual(
      second.graph.edges.map((e) => `${e.source}>${e.target}:${e.status}`),
    );
  });
});
