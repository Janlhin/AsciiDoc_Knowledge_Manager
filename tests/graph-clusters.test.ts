/**
 * #324 P3: deterministic community detection (connected components).
 * Ordering, singleton isolation, stability and palette are all deterministic.
 */
import { describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode } from "@core/types";
import { detectCommunities, communityColor } from "@features/graph/graphClusters";

const node = (id: string): GraphNode => ({ id, label: id, resolved: true, degree: 0 });
const edge = (source: string, target: string): GraphEdge => ({ source, target, kind: "link" });

describe("detectCommunities", () => {
  it("puts each connected component in one community", () => {
    const nodes = ["a", "b", "c", "d", "e"].map(node);
    const edges = [edge("a", "b"), edge("b", "c"), edge("d", "e")];
    const { communityOf, communities } = detectCommunities(nodes, edges);
    expect(communities).toBe(2);
    expect(communityOf.get("a")).toBe(communityOf.get("b"));
    expect(communityOf.get("b")).toBe(communityOf.get("c"));
    expect(communityOf.get("d")).toBe(communityOf.get("e"));
    expect(communityOf.get("a")).not.toBe(communityOf.get("d"));
  });

  it("gives every isolated node its own singleton community", () => {
    const nodes = ["a", "b", "c"].map(node);
    const { communityOf, communities } = detectCommunities(nodes, []);
    expect(communities).toBe(3);
    expect(communityOf.get("a")).not.toBe(communityOf.get("b"));
  });

  it("orders communities by size desc, tie-break smallest member id", () => {
    // two size-2 components + one singleton; expect the size-2 groups first.
    const nodes = ["x", "y", "b", "c", "z"].map(node);
    const edges = [edge("x", "y"), edge("b", "c")];
    const { communityOf, communities } = detectCommunities(nodes, edges);
    expect(communities).toBe(3);
    const first = communityOf.get("b")!;
    // tie-break: "b" < "x", so the b-c component leads
    expect(first).toBe(0);
    expect(communityOf.get("x")).toBe(1);
    expect(communityOf.get("z")).toBe(2);
  });

  it("is deterministic regardless of input order", () => {
    const forward = ["a", "b", "c", "d"].map(node);
    const reverse = ["d", "c", "b", "a"].map(node);
    const edges = [edge("a", "b"), edge("c", "d")];
    const first = detectCommunities(forward, edges);
    const second = detectCommunities(reverse, edges);
    expect(second.communities).toBe(first.communities);
    for (const id of ["a", "b", "c", "d"]) {
      expect(second.communityOf.get(id)).toBe(first.communityOf.get(id));
    }
  });

  it("ignores dangling edges whose endpoint is absent", () => {
    const nodes = [node("a")];
    const edges = [edge("a", "ghost")];
    const { communityOf, communities } = detectCommunities(nodes, edges);
    expect(communities).toBe(1);
    expect(communityOf.get("a")).toBe(0);
  });
});

describe("communityColor", () => {
  it("is stable for the same community id and finite", () => {
    expect(communityColor(0, 5)).toBe(communityColor(0, 5));
    expect(communityColor(3, 5)).not.toBe(communityColor(0, 5));
    expect(communityColor(0, 1)).toMatch(/hsl\(/);
  });
});
