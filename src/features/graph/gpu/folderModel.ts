/**
 * T-063 phase-3 — GPU folder-mode adapter.
 *
 * Bridges the CPU folder-aggregation pure layer (`folderGraph.ts`) onto the GPU
 * `GpuGraph` contract. The folder semantics (three-state attribution, roll-up,
 * internal loops, pseudo bucket, depth cap, collapse state) are owned by the
 * shared pure layer; this module only translates its visible folders/docs and
 * representative edges into indexed GPU nodes/edges. No DOM, WebGL or React
 * imports, so it stays unit-testable off the Tauri runtime.
 *
 * Folder super-node ids are namespaced with {@link FOLDER_NODE_PREFIX} so they can
 * never collide with a vault note path, and so the GPU picking / open-node path
 * treats them as non-openable (like `tag:` / `attachment:` aux halves).
 */
import type { GraphNode } from "@core/types";
import {
  buildFolderGraph,
  buildRepresentativeEdges,
  PSEUDO_FOLDER_ID,
  ROOT_FOLDER_ID,
  selectVisible,
  type FolderEntry,
  type RepresentativeEdge,
} from "../folderGraph";
import type { GpuEdge, GpuEdgeKind, GpuGraph, GpuNode } from "./types";

/** Prefix namespacing a folder super-node id from a plain vault note path. */
export const FOLDER_NODE_PREFIX = "folder:";

/** Folder super-node id for a normalized folder key. */
export function folderNodeId(key: string): string {
  return FOLDER_NODE_PREFIX + key;
}

/** Reverse of {@link folderNodeId}; undefined when the id is not a folder node. */
export function folderKeyOfNodeId(id: string): string | undefined {
  return id.startsWith(FOLDER_NODE_PREFIX) ? id.slice(FOLDER_NODE_PREFIX.length) : undefined;
}

/** Adapter inputs for one folder-mode frame. */
export interface GpuFolderInput {
  /** Resolved/ghost notes from the metadata graph (unresolved ghosts are dropped). */
  notes: readonly GraphNode[];
  /** Classified three-state references (reference report, or graph-edge fallback). */
  entries: readonly FolderEntry[];
  /** Folders the user folded; their whole subtree is hidden. */
  collapsed?: ReadonlySet<string>;
  /**
   * Folders the user explicitly opened. When provided, every other folder in the
   * built graph is treated as folded (root always stays open). Precedence over
   * `collapsed`; the two are not combined.
   */
  expanded?: ReadonlySet<string>;
  /** Max folder depth shown, relative to `focusRoot` (root = 0, top-level = 1). */
  depthCap: number;
  /** Restrict the view to this folder's subtree (default: whole vault). */
  focusRoot?: string;
  /** Draw same-folder references as internal loops. */
  showInternal: boolean;
  /** Hide the unattributable-target pseudo bucket. */
  hidePseudo: boolean;
  /** Hide folders with no notes anywhere in their subtree. */
  hideEmptyFolders: boolean;
  /** Optional target resolver bound to the metadata index. */
  resolveTarget?: (target: string, sourcePath: string) => string | null;
}

/** Result handed to the GPU layout / renderer / picking layers. */
export interface GpuFolderResult {
  graph: GpuGraph;
  /** folder super-node gpu index, keyed by folder node id. */
  folderNodeIndex: Map<string, number>;
  /** Visible vault note ids (doc nodes), for picking / label decisions. */
  docIds: Set<string>;
}

/** Decide the representative edge kind from its two endpoints. */
function edgeKindOf(edge: RepresentativeEdge): GpuEdgeKind {
  if (edge.internal) return "internal";
  const sFolder = edge.source.kind === "folder";
  const tFolder = edge.target.kind === "folder";
  if (sFolder && tFolder) return "folder";
  if (!sFolder && !tFolder) return "doc";
  return "doc-folder";
}

/**
 * Build the renderer-facing folder graph. Deterministic for a given input: node
 * order follows the shared folder graph's insertion order; edges follow the
 * representative-edge de-duplicated order.
 */
export function buildGpuFolderGraph(input: GpuFolderInput): GpuFolderResult {
  const folderGraph = buildFolderGraph(input.notes, input.entries, {
    resolveTarget: input.resolveTarget,
  });
  // `expanded` (view state) wins: every built folder that was not explicitly
  // opened is folded; the synthetic root always stays open.
  let collapsed: ReadonlySet<string>;
  if (input.expanded) {
    collapsed = new Set(
      [...folderGraph.folders.keys()].filter(
        (k) => k !== ROOT_FOLDER_ID && !input.expanded!.has(k),
      ),
    );
  } else {
    collapsed = input.collapsed ?? new Set<string>();
  }
  const visibility = selectVisible(folderGraph, {
    collapsed,
    depthCap: input.depthCap,
    focusRoot: input.focusRoot,
    hidePseudo: input.hidePseudo,
    hideEmptyFolders: input.hideEmptyFolders,
  });

  const nodes: GpuNode[] = [];
  const folderIndexById = new Map<string, number>();
  const docIndexById = new Map<string, number>();
  const docIds = new Set<string>();

  // Folder super-nodes first (stable folder order), then visible docs.
  for (const key of visibility.visibleFolders) {
    const folder = folderGraph.folders.get(key);
    if (!folder) continue;
    const id = folderNodeId(key);
    folderIndexById.set(id, nodes.length);
    nodes.push({
      id,
      label: folder.label,
      resolved: true,
      degree: 0,
      folderId: key,
      docCount: folder.docCount,
      childFolders: folder.childFolders.length,
      depth: folder.depth,
      pseudo: folder.pseudo,
    });
  }

  for (const docId of visibility.visibleDocs) {
    const doc = folderGraph.docs.get(docId);
    if (!doc) continue;
    docIndexById.set(docId, nodes.length);
    docIds.add(docId);
    nodes.push({
      id: doc.id,
      label: doc.label,
      resolved: true,
      degree: doc.degree,
    });
  }

  const representative = buildRepresentativeEdges(folderGraph, visibility, {
    showInternal: input.showInternal,
  });

  const endpointIndex = (
    ep: RepresentativeEdge["source"],
  ): number | undefined =>
    ep.kind === "folder"
      ? folderIndexById.get(folderNodeId(ep.key))
      : docIndexById.get(ep.id);

  const edges: GpuEdge[] = [];
  const degreeAccum = new Array<number>(nodes.length).fill(0);

  for (const ref of representative) {
    const source = endpointIndex(ref.source);
    const target = endpointIndex(ref.target);
    if (source === undefined || target === undefined) continue;
    const kind = edgeKindOf(ref);
    const broken = ref.status === "broken";
    // Direction is source→target along the reference; internal loops carry no arrow.
    const arrowDir: GpuEdge["arrowDir"] = ref.internal ? 0 : 1;
    edges.push({
      source,
      target,
      broken,
      edgeKind: kind,
      count: ref.count,
      status: ref.status,
      internal: ref.internal,
      arrowDir,
    });
    degreeAccum[source] += 1;
    degreeAccum[target] += 1;
  }

  // Folder super-node degree follows the representative edges it participates in;
  // doc nodes keep their original note degree.
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.folderId !== undefined) node.degree = degreeAccum[i];
  }

  return { graph: { nodes, edges }, folderNodeIndex: folderIndexById, docIds };
}

/**
 * Fallback classified entries derived from the plain metadata graph when the
 * three-state reference report is unavailable. Mirrors the CPU folder fallback
 * (`entriesFromGraphEdges`) so the GPU view shows neutral edges instead of none.
 */
export function folderEntriesFromGraphEdges(
  edges: readonly { source: string; target: string; kind?: "broken" }[],
): FolderEntry[] {
  return edges
    .filter((e) => e.source && !e.source.startsWith("unresolved:"))
    .map((e) => ({
      sourcePath: e.source,
      target: e.target,
      status: e.kind === "broken" ? "broken" : "resolved",
    }));
}

/** Re-export the shared root / pseudo ids so callers resolve folder state in one place. */
export { ROOT_FOLDER_ID, PSEUDO_FOLDER_ID };
