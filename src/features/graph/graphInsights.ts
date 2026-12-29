/**
 * #324 P3: pure statistics over the visible graph for the insights panel.
 *
 * Computes, deterministically:
 *  - degree-centrality Top N notes;
 *  - broken-edge list (three-state verdict);
 *  - orphan notes (degree 0);
 *  - folder distribution (top-level segment);
 *  - tag distribution (tag nodes).
 *
 * Inputs are the already-filtered rendered node/edge sets; this module does
 * not touch prefs, the view, or the vault. Pure + exported for unit tests.
 */
import type { GraphEdge, GraphNode } from "@core/types";
import {
  ATTACHMENT_PREFIX,
  TAG_PREFIX,
  edgeKey,
  edgeStatusBucket,
  type GraphEdgeStatus,
} from "./graphPrefs";

export interface InsightNodeEntry {
  id: string;
  label: string;
  degree: number;
}

export interface InsightEdgeEntry {
  source: string;
  sourceLabel: string;
  target: string;
  targetLabel: string;
  status: GraphEdgeStatus;
}

export interface InsightBucketEntry {
  key: string;
  label: string;
  count: number;
  ids: string[];
}

export interface GraphInsights {
  /** resolved notes counted (excludes tag/attachment aux nodes). */
  totalNotes: number;
  topDegree: InsightNodeEntry[];
  broken: InsightEdgeEntry[];
  orphans: InsightNodeEntry[];
  folders: InsightBucketEntry[];
  tags: InsightBucketEntry[];
}

export interface InsightOptions {
  topN: number;
  /** edgeKey(source,target) → three-state verdict; absent → plain kind fallback. */
  edgeStatus?: ReadonlyMap<string, GraphEdgeStatus>;
}

const isAux = (id: string): boolean =>
  id.startsWith(TAG_PREFIX) || id.startsWith(ATTACHMENT_PREFIX);

/** Top-level folder segment of a note path; "" = vault root. */
function folderKey(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function sortedNodeEntries(notes: InsightNodeEntry[]): InsightNodeEntry[] {
  return [...notes].sort((a, b) => b.degree - a.degree || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Compute all insight buckets for the rendered graph. Never mutates inputs. */
export function computeInsights(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  opts: InsightOptions,
): GraphInsights {
  const labelOf = new Map<string, string>();
  const notes: InsightNodeEntry[] = [];
  const tagNodes: InsightNodeEntry[] = [];

  for (const n of nodes) {
    labelOf.set(n.id, n.label);
    if (n.id.startsWith(TAG_PREFIX)) {
      tagNodes.push({ id: n.id, label: n.label, degree: n.degree });
    }
    if (!n.resolved || isAux(n.id)) continue;
    notes.push({ id: n.id, label: n.label, degree: n.degree });
  }

  // ---- broken edges (three-state verdict) ----
  const broken: InsightEdgeEntry[] = [];
  for (const e of edges) {
    const status =
      opts.edgeStatus?.get(edgeKey(e.source, e.target)) ??
      edgeStatusBucket(undefined, e.kind);
    if (status !== "broken") continue;
    broken.push({
      source: e.source,
      sourceLabel: labelOf.get(e.source) ?? e.source,
      target: e.target,
      targetLabel: labelOf.get(e.target) ?? e.target,
      status,
    });
  }
  broken.sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.target.localeCompare(b.target),
  );

  // ---- orphans ----
  const orphans = sortedNodeEntries(notes.filter((n) => n.degree === 0));

  // ---- folder distribution (top-level segment) ----
  const folderMap = new Map<string, InsightBucketEntry>();
  for (const n of notes) {
    const key = folderKey(n.id);
    const label = key === "" ? "Root" : key;
    const bucket = folderMap.get(key);
    if (bucket) {
      bucket.count += 1;
      bucket.ids.push(n.id);
    } else {
      folderMap.set(key, { key, label, count: 1, ids: [n.id] });
    }
  }
  const folders: InsightBucketEntry[] = [...folderMap.values()]
    .map((b) => ({ ...b, ids: [...b.ids].sort() }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  // ---- tag distribution ----
  const tagMap = new Map<string, InsightBucketEntry>();
  for (const t of tagNodes) {
    const bucket = tagMap.get(t.label);
    if (bucket) {
      bucket.count += t.degree;
      bucket.ids.push(t.id);
    } else {
      tagMap.set(t.label, { key: t.label, label: t.label, count: t.degree, ids: [t.id] });
    }
  }
  const tags: InsightBucketEntry[] = [...tagMap.values()]
    .map((b) => ({ ...b, ids: [...b.ids].sort() }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const topN = Math.max(1, Math.round(opts.topN));
  return {
    totalNotes: notes.length,
    topDegree: sortedNodeEntries(notes).slice(0, topN),
    broken,
    orphans,
    folders,
    tags,
  };
}
