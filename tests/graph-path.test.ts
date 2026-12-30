/**
 * #324 P1: shortest-path query over the CPU graph — BFS direction, unreachable,
 * three-state hop statuses. Pure module, no DOM.
 */
import { describe, expect, it } from "vitest";
import { resolveGraphPath, findShortestPath } from "@features/graph/graphPath";

const edges = [
  { source: "a", target: "b", status: "resolved" as const },
  { source: "b", target: "c", status: "broken" as const },
  { source: "c", target: "d", status: "unresolved" as const },
  // alternative longer route a→x→c
  { source: "a", target: "x", status: "resolved" as const },
  { source: "x", target: "c", status: "resolved" as const },
];

describe("findShortestPath", () => {
  it("directed: walks source→target and returns the shortest hop path", () => {
    expect(findShortestPath(edges, "a", "c")).toEqual(["a", "b", "c"]);
  });

  it("directed: reverse direction is unreachable when edges are one-way", () => {
    expect(findShortestPath(edges, "c", "a")).toBeNull();
  });

  it("undirected: traverses both ways", () => {
    expect(findShortestPath(edges, "c", "a", { directed: false })).toEqual(["c", "b", "a"]);
  });

  it("returns null for disconnected endpoints", () => {
    expect(findShortestPath(edges, "a", "nowhere")).toBeNull();
    expect(findShortestPath([], "a", "b")).toBeNull();
  });

  it("returns null for the same endpoint", () => {
    expect(findShortestPath(edges, "a", "a")).toBeNull();
  });
});

describe("resolveGraphPath", () => {
  it("carries ordered hops + per-edge three-state statuses", () => {
    const r = resolveGraphPath(edges, "a", "c");
    expect(r?.nodes).toEqual(["a", "b", "c"]);
    expect(r?.edges).toHaveLength(2);
    expect(r?.statuses.get(r!.edges[0])).toBe("resolved");
    expect(r?.statuses.get(r!.edges[1])).toBe("broken");
  });

  it("reports unreachable as null", () => {
    expect(resolveGraphPath(edges, "d", "a")).toBeNull();
  });
});
