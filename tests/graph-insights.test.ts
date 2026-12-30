/**
 * #324 P2: pure statistics computations for the insights panel.
 * Top-N degree, broken-edge list, orphans, folder + tag distributions.
 */
import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "@core/types";
import { computeInsights } from "@features/graph/graphInsights";

const note = (id: string, degree: number, folderId?: string): GraphNode => ({
  id,
  label: id.split("/").pop() ?? id,
  resolved: true,
  degree,
  folderId,
});

const tag = (id: string, degree: number): GraphNode => ({
  id: `tag:${id}`,
  label: id,
  resolved: true,
  degree,
});

const edge = (source: string, target: string, kind: "link" | "attachment" = "link"): GraphEdge => ({
  source,
  target,
  kind,
});

describe("graph insights: degree centrality", () => {
  it("orders notes by degree desc, tie-break id asc, and slices to Top N", () => {
    const nodes = [note("a.md", 3), note("b.md", 2), note("c.md", 1), note("d.md", 0), tag("work", 2)];
    const edges = [edge("a.md", "b.md"), edge("a.md", "c.md"), edge("a.md", "d.md"), edge("b.md", "c.md")];
    const out = computeInsights(nodes, edges, { topN: 2 });
    expect(out.topDegree.map((n) => n.id)).toEqual(["a.md", "b.md"]);
  });

  it("tie-break on equal degree uses ascending id", () => {
    const nodes = [note("z.md", 1), note("a.md", 1), note("m.md", 1)];
    const out = computeInsights(nodes, [], { topN: 10 });
    expect(out.topDegree.map((n) => n.id)).toEqual(["a.md", "m.md", "z.md"]);
  });
});

describe("graph insights: broken edges", () => {
  it("lists only broken verdicts, sorted source→target", () => {
    const nodes = [note("a.md", 2), note("b.md", 1), note("c.md", 0)];
    const edges = [edge("a.md", "b.md"), edge("a.md", "missing.md"), edge("c.md", "ghost.md")];
    const status = new Map([
      ["a.md\u0000b.md", "resolved"],
      ["a.md\u0000missing.md", "broken"],
      ["c.md\u0000ghost.md", "unresolved"],
    ]);
    const out = computeInsights(nodes, edges, { topN: 10, edgeStatus: status });
    expect(out.broken.map((e) => e.target)).toEqual(["missing.md"]);
    expect(out.broken[0].status).toBe("broken");
  });
});

describe("graph insights: orphans", () => {
  it("keeps resolved notes with degree 0, excludes aux nodes", () => {
    const nodes = [note("a.md", 1), note("lonely.md", 0), tag("work", 3)];
    const edges = [edge("a.md", "tag:work")];
    const out = computeInsights(nodes, edges, { topN: 10 });
    expect(out.orphans.map((n) => n.id)).toEqual(["lonely.md"]);
    expect(out.totalNotes).toBe(2);
  });
});

describe("graph insights: folder distribution", () => {
  it("groups by top-level segment, root bucket labelled Root", () => {
    const nodes = [
      note("inbox/one.md", 1),
      note("inbox/two.md", 0),
      note("projects/alpha.md", 1),
      note("root.md", 0),
    ];
    const out = computeInsights(nodes, [], { topN: 10 });
    const folders = Object.fromEntries(out.folders.map((f) => [f.label, f.count]));
    expect(folders).toEqual({ inbox: 2, projects: 1, Root: 1 });
  });
});

describe("graph insights: tag distribution", () => {
  it("counts tag references by tag node degree", () => {
    const nodes = [note("a.md", 1), note("b.md", 1), tag("work", 2)];
    const edges = [edge("a.md", "tag:work"), edge("b.md", "tag:work")];
    const out = computeInsights(nodes, edges, { topN: 10 });
    expect(out.tags).toEqual([{ key: "work", label: "work", count: 2, ids: ["tag:work"] }]);
  });
});

describe("graph insights: determinism + empty", () => {
  it("is stable across repeated runs", () => {
    const nodes = [note("a.md", 2), note("b.md", 0), tag("work", 1)];
    const edges = [edge("a.md", "tag:work")];
    const first = computeInsights(nodes, edges, { topN: 5 });
    const second = computeInsights(nodes, edges, { topN: 5 });
    expect(second).toEqual(first);
  });

  it("returns empty buckets for an empty graph", () => {
    const out = computeInsights([], [], { topN: 10 });
    expect(out).toEqual({
      totalNotes: 0,
      topDegree: [],
      broken: [],
      orphans: [],
      folders: [],
      tags: [],
    });
  });
});
