/**
 * #324 P3: deterministic community detection for the visible graph.
 *
 * Scope: connected components over the rendered (undirected) edge set — zero new
 * heavy dependency, fully deterministic, stable across rebuilds for an unchanged
 * node/edge set. Determinism guarantees:
 *  - adjacency neighbours are visited in ascending node-id order;
 *  - components are ordered by size desc, then by smallest member id asc;
 *  - community ids are assigned in that order (0 … k-1).
 *
 * A node with no edge is its own singleton community.
 */
import type { GraphEdge, GraphNode } from "@core/types";

/** Build an undirected adjacency map from the rendered edge set. */
function buildAdjacency(
  edges: readonly { source: string; target: string }[],
  nodeIds: ReadonlySet<string>,
): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    if (!nodeIds.has(a) || !nodeIds.has(b)) return;
    const list = adj.get(a);
    if (list) list.push(b);
    else adj.set(a, [b]);
  };
  for (const e of edges) {
    add(e.source, e.target);
    add(e.target, e.source);
  }
  for (const list of adj.values()) list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return adj;
}

/**
 * Detect connected components. Returns a map of node id → community index, and
 * the number of communities (length of the assignment order).
 */
export function detectCommunities(
  nodes: readonly Pick<GraphNode, "id">[],
  edges: readonly Pick<GraphEdge, "source" | "target">[],
): { communityOf: Map<string, number>; communities: number } {
  const ids = nodes.map((n) => n.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const idSet = new Set(ids);
  const adj = buildAdjacency(edges, idSet);

  const visited = new Set<string>();
  const components: string[][] = [];
  for (const start of ids) {
    if (visited.has(start)) continue;
    const comp: string[] = [];
    const queue: string[] = [start];
    visited.add(start);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const nb of adj.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    comp.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    components.push(comp);
  }

  // Order: largest first; tie-break by smallest member id ascending.
  // Community indices are assigned in this order; hue uses a fixed golden-angle
  // step per index so adjacent communities keep distinct colors.
  components.sort(
    (a, b) => b.length - a.length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  );

  const communityOf = new Map<string, number>();
  components.forEach((comp, idx) => {
    for (const id of comp) communityOf.set(id, idx);
  });
  return { communityOf, communities: components.length };
}

/**
 * Deterministic community colour: golden-angle hue spread around the wheel,
 * fixed saturation/lightness so communities are visually separable.
 * `total` keeps the hue spread even as the community count grows.
 */
export function communityColor(communityId: number, total: number): string {
  const count = Math.max(1, total);
  const hue = Math.round(((communityId * 137.508) % 360 + 360) % 360);
  const sat = 58;
  const light = communityId < count ? 56 : 50;
  return `hsl(${hue}, ${sat}%, ${light}%)`;
}
