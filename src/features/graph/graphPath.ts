/**
 * #324 P1: shortest-path query over the CPU graph (global / local modes).
 *
 * Pure, no React / DOM dependency so it can be unit-tested directly. Edges are
 * reference links: `source` references `target`, so the default BFS is directed
 * (source → target). An undirected toggle treats every link as bidirectional,
 * matching the legacy local-graph BFS direction semantics.
 *
 * Unreachable endpoints return `null`; the UI renders the "no path" state itself.
 */
import { edgeKey, type GraphEdgeStatus } from "./graphPrefs";

export interface PathEdge {
  source: string;
  target: string;
  status?: GraphEdgeStatus;
}

export interface GraphPathResult {
  /** Ordered node ids: [source, …, target]. Empty when unreachable. */
  nodes: string[];
  /** Ordered `edgeKey(source, target)` entries for each hop of `nodes`. */
  edges: string[];
  /** Per-hop verdict bucket, keyed by `edgeKey`. */
  statuses: ReadonlyMap<string, GraphEdgeStatus>;
}

/**
 * BFS over `edges` for the shortest hop-count path from `source` to `target`.
 *
 * @param directed default true = follow the reference direction (source→target).
 *   false = traverse both directions (undirected).
 * @returns the ordered node id list, or `null` when unreachable / same node /
 *   an endpoint is absent from the edge set.
 */
export function findShortestPath(
  edges: readonly PathEdge[],
  source: string,
  target: string,
  opts: { directed?: boolean } = {},
): string[] | null {
  if (!source || !target || source === target) return null;

  const adjacency = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.source === e.target) continue;
    if (!adjacency.has(e.source)) adjacency.set(e.source, []);
    adjacency.get(e.source)!.push(e.target);
    if (opts.directed === false) {
      if (!adjacency.has(e.target)) adjacency.set(e.target, []);
      adjacency.get(e.target)!.push(e.source);
    }
    seen.add(e.source);
    seen.add(e.target);
  }
  if (!seen.has(source) || !seen.has(target)) return null;

  // BFS with parent pointers so the first hit is the shortest hop path.
  const parent = new Map<string, string>();
  const queue: string[] = [source];
  const visited = new Set<string>([source]);
  let found = false;

  while (queue.length > 0 && !found) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, current);
      if (next === target) {
        found = true;
        break;
      }
      queue.push(next);
    }
  }
  if (!found) return null;

  const path: string[] = [target];
  let cursor = target;
  while (cursor !== source) {
    const p = parent.get(cursor);
    if (p === undefined) return null;
    path.unshift(p);
    cursor = p;
  }
  return path;
}

/** Build the full path result (nodes, hop edge keys, per-hop statuses) for a
 *  traceable path. Returns `null` when unreachable. */
export function resolveGraphPath(
  edges: readonly PathEdge[],
  source: string,
  target: string,
  opts: { directed?: boolean } = {},
): GraphPathResult | null {
  const nodes = findShortestPath(edges, source, target, opts);
  if (!nodes) return null;
  const statuses = new Map<string, GraphEdgeStatus>();
  const edgeKeys: string[] = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const s = nodes[i];
    const t = nodes[i + 1];
    const hit = edges.find(
      (e) =>
        e.source === s && e.target === t ||
        (opts.directed === false && e.source === t && e.target === s),
    );
    const key = hit ? edgeKey(hit.source, hit.target) : edgeKey(s, t);
    edgeKeys.push(key);
    if (hit?.status) statuses.set(key, hit.status);
  }
  return { nodes, edges: edgeKeys, statuses };
}
