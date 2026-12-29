/**
 * #322 regression — one representative edge per visible endpoint pair.
 *
 * Same-folder-pair references that happen to have mixed statuses must merge
 * into ONE primary edge (resolved / effective priority first, then unresolved,
 * then broken) instead of stacking a red dashed broken edge on top of a solid
 * edge. The exact per-status counts and source→target details stay attached.
 */
import { describe, expect, it } from "vitest";
import {
  buildFolderGraph,
  buildRepresentativeEdges,
  selectVisible,
  threeStateCounts,
  type FolderEntry,
  type GraphNode,
} from "@features/graph/folderGraph";

function note(id: string): GraphNode {
  return { id, label: id.split("/").pop()!, resolved: true, degree: 1 };
}

function entry(sourcePath: string, target: string, status: FolderEntry["status"]): FolderEntry {
  return { sourcePath, target, status };
}

const resolverFor = (notes: readonly GraphNode[]) => (target: string) =>
  notes.find((n) => n.id === target)?.id ?? null;

describe("#322 representative edge consolidation by endpoint pair", () => {
  it("labels nested ancestor folders by their own directory name, not a child subfolder", () => {
    const graph = buildFolderGraph([note("10 Standard/10a Rules/Rule_01.adoc")], [], {});
    expect(graph.folders.get("10 standard")?.label).toBe("10 Standard");
    expect(graph.folders.get("10 standard/10a rules")?.label).toBe("10a Rules");
  });

  it("merges mixed-status references between the same two folders into one effective primary edge", () => {
    const notes = [note("a/one.adoc"), note("b/two.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("a/one.adoc", "b/two.adoc", "resolved"),
        entry("a/one.adoc", "b/missing.adoc", "broken"),
        entry("a/one.adoc", "b/two.adoc#anchor", "resolved"),
      ],
      { resolveTarget: (t) => (t.includes("#") ? resolverFor(notes)(t.split("#")[0]) : resolverFor(notes)(t)) ?? null },
    );
    const allFolded = new Set([...graph.folders.keys()].filter((k) => k !== ""));
    const vis = selectVisible(graph, { collapsed: allFolded, depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });

    const cross = edges.filter((e) => e.source.kind === "folder" && e.source.key === "a" && e.target.kind === "folder" && e.target.key === "b");
    expect(cross).toHaveLength(1);
    expect(cross[0].status).toBe("resolved");
    expect(cross[0].count).toBe(3);
    expect(cross[0].statusCounts).toEqual({
      resolved: 2,
      "anchor-missing": 0,
      broken: 1,
      unresolved: 0,
    });
    expect(threeStateCounts(cross[0].statusCounts)).toEqual({
      effective: 2,
      broken: 1,
      unresolved: 0,
    });
    expect(cross[0].refs).toHaveLength(3);
  });

  it("uses unresolved over broken when an endpoint pair has no effective link", () => {
    const notes = [note("a/one.adoc")];
    const graph = buildFolderGraph(
      notes,
      [
        entry("a/one.adoc", "missing-a.adoc", "broken"),
        entry("a/one.adoc", "{attr}/x.adoc", "unresolved"),
      ],
      { resolveTarget: () => null },
    );
    const vis = selectVisible(graph, { collapsed: new Set(), depthCap: 1 });
    const edges = buildRepresentativeEdges(graph, vis, { showInternal: true });
    const toPseudo = edges.filter((e) => e.target.kind === "folder" && e.target.key === graph.pseudoId);
    expect(toPseudo).toHaveLength(1);
    expect(toPseudo[0].status).toBe("unresolved");
    expect(toPseudo[0].count).toBe(2);
    expect(toPseudo[0].statusCounts.broken).toBe(1);
    expect(toPseudo[0].statusCounts.unresolved).toBe(1);
  });
});
