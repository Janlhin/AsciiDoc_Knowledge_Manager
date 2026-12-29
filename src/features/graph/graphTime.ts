/**
 * #324 P3: time-dimension coloring / filtering for the graph.
 *
 * Pure, deterministic, no dependency on the view. A node's mtime is carried
 * from the vault metadata layer; absent/0/non-finite mtime degrades to the
 * `unknown` bucket — it is never silently dropped from a filtered graph.
 *
 * Buckets:
 *  - `recent`:  mtime >= cutoff (within the recent window)
 *  - `older`:   mtime <  cutoff
 *  - `unknown`: mtime missing / non-positive (metadata could not supply it)
 */
import type { GraphEdge, GraphNode } from "@core/types";
import type { GraphTimePrefs } from "./graphPrefs";

export type TimeBucket = "recent" | "older" | "unknown";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Epoch-ms cutoff for the recent window. `now` injectable for tests. */
export function recentCutoff(recentDays: number, now: number): number {
  const days = Number.isFinite(recentDays) ? Math.max(1, Math.round(recentDays)) : 30;
  return now - days * DAY_MS;
}

/** Classify one node by its mtime against the cutoff. Missing time → `unknown`. */
export function timeBucket(node: Pick<GraphNode, "mtime">, cutoff: number): TimeBucket {
  const m = node.mtime;
  if (typeof m !== "number" || !Number.isFinite(m) || m <= 0) return "unknown";
  return m >= cutoff ? "recent" : "older";
}

/** Bucket every node; returns a map of node id → bucket. */
export function classifyTimeNodes(
  nodes: readonly Pick<GraphNode, "id" | "mtime">[],
  prefs: GraphTimePrefs,
  now: number,
): Map<string, TimeBucket> {
  const cutoff = recentCutoff(prefs.recentDays, now);
  const out = new Map<string, TimeBucket>();
  for (const n of nodes) out.set(n.id, timeBucket(n, cutoff));
  return out;
}

/**
 * In `filter` mode, drop nodes older than the window and any edge touching one.
 * `unknown` nodes are kept (degrade gracefully). `off`/`color` modes keep the
 * input set unchanged. Pure: never mutates the inputs.
 */
export function filterByTime<N extends GraphNode, E extends GraphEdge>(
  nodes: readonly N[],
  edges: readonly E[],
  prefs: GraphTimePrefs,
  now: number,
): { nodes: N[]; edges: E[] } {
  if (prefs.mode !== "filter") return { nodes: [...nodes], edges: [...edges] };
  const cutoff = recentCutoff(prefs.recentDays, now);
  const kept = new Set<string>();
  for (const n of nodes) {
    if (timeBucket(n, cutoff) !== "older") kept.add(n.id);
  }
  return {
    nodes: nodes.filter((n) => kept.has(n.id)),
    edges: edges.filter((e) => kept.has(e.source) && kept.has(e.target)),
  };
}

/** Per-bucket palette (defaults match the existing tag/attachment/accent look). */
export interface TimePalette {
  recent: string;
  older: string;
  unknown: string;
}

export const DEFAULT_TIME_PALETTE: TimePalette = {
  recent: "#3aa655",
  older: "#8f8f8f",
  unknown: "#6b7280",
};

/** Fill colour for a bucket; falls back to the palette default per bucket. */
export function timeColorForBucket(
  bucket: TimeBucket,
  palette: Partial<TimePalette> = {},
): string {
  const p = { ...DEFAULT_TIME_PALETTE, ...palette };
  return p[bucket];
}

/** Tally buckets for the legend / insights panel. */
export function tallyTimeBuckets(
  buckets: ReadonlyMap<string, TimeBucket>,
): Record<TimeBucket, number> {
  const tally: Record<TimeBucket, number> = { recent: 0, older: 0, unknown: 0 };
  for (const b of buckets.values()) tally[b] += 1;
  return tally;
}
