/**
 * Folder-aggregated graph — pure build layer for the canvas graph's "folder" mode.
 *
 * Folders are ordinary graph nodes: they take part in the same force layout as
 * the notes, and expanding one swaps a single aggregated node for its children
 * (child folders + direct docs) inside that same simulation. Nothing here draws
 * a container box; the view only needs folder nodes, visible docs and a single
 * de-duplicated edge list.
 *
 * Every reference is classified upstream (three-state authority) and attributed
 * here to a folder key or the unattributable pseudo bucket. Edges are then
 * derived from those raw references, mapping each endpoint to the node a user
 * can actually see: a visible doc, or the nearest visible folder above it. One
 * reference therefore yields exactly one edge — no folder-level and doc-level
 * double counting.
 *
 * No I/O, no app singletons, no rendering — fully unit-testable off the Tauri
 * runtime.
 */
import type { GraphEdge, GraphNode, LinkRefStatus } from "@core/types";

/** Re-exported so callers/tests name the status union from one place. */
export type FolderStatus = LinkRefStatus;

/** One classified reference, as produced by the reference report. */
export interface FolderEntry {
  /** Source vault-relative path (an indexed note). */
  sourcePath: string;
  /** Raw target as written in the source. */
  target: string;
  /** Already classified by the shared reference status engine. */
  status: FolderStatus;
}

/** A note living inside a folder node. */
export interface FolderDoc {
  /** Note path (graph node id). */
  id: string;
  label: string;
  degree: number;
  /** Normalized folder key; "" = vault root. */
  folder: string;
}

/** A folder node in the graph. */
export interface FolderNode {
  /** Normalized folder key; "" = the synthetic vault root. */
  id: string;
  /** Display label (original casing). */
  label: string;
  /** 0 for the synthetic root, 1 for top-level folders, ... */
  depth: number;
  /** Parent folder id; null only for the synthetic root. */
  parent: string | null;
  childFolders: string[];
  /** Doc ids directly inside this folder (not in subfolders). */
  docs: string[];
  docCount: number;
  /** True for the unattributable-target pseudo bucket. */
  pseudo: boolean;
}

/**
 * Neutral fallback entries derived from the metadata graph when the three-state
 * reference report is not available yet (or its run failed). Unresolved targets
 * already marked by the metadata graph stay `broken`; all other edges use the
 * neutral `resolved` style until the precise report arrives and replaces them.
 */
export function entriesFromGraphEdges(edges: readonly GraphEdge[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of edges) {
    if (!e.source || e.source.startsWith("unresolved:")) continue;
    out.push({
      sourcePath: e.source,
      target: e.target,
      status: e.kind === "broken" ? "broken" : "resolved",
    });
  }
  return out;
}

/** One classified reference with both endpoints already attributed. */
export interface FolderRef {
  /** Source note path (always an indexed note). */
  source: string;
  /** Folder key owning the source note. */
  sourceFolder: string;
  /** Resolved target note path, or null when the target is not an indexed note. */
  target: string | null;
  /** Folder key (or pseudo bucket id) owning the target side. */
  targetFolder: string;
  status: FolderStatus;
}

export interface FolderGraph {
  folders: Map<string, FolderNode>;
  docs: Map<string, FolderDoc>;
  /** Raw classified references, attributed to folders. Edge lists derive from these. */
  refs: FolderRef[];
  /** Folder id of the unattributable-target pseudo bucket. */
  pseudoId: string;
}

/** Pseudo bucket id — references that cannot be attributed to any folder. */
export const PSEUDO_FOLDER_ID = "__unattributable__";

/** Synthetic vault-root folder id (notes sitting directly at the vault root). */
export const ROOT_FOLDER_ID = "";

/**
 * Normalize a vault path for folder-key comparison.
 *
 * - backslashes become forward slashes;
 * - case folds (comparison is case-insensitive);
 * - `.` segments are dropped;
 * - `..` segments pop a parent, clamped at the vault root (never escapes above);
 * - repeated slashes and trailing slashes collapse.
 *
 * The returned key is lowercased; callers keep the original casing for labels.
 */
export function normalizePath(raw: string): string {
  if (!raw) return "";
  const flat = raw.replace(/\\/g, "/").trim().toLowerCase();
  const out: string[] = [];
  for (const seg of flat.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

/** Normalized folder key of a path; "" when the note sits at the vault root. */
export function folderOfPath(path: string): string {
  const norm = normalizePath(path);
  const i = norm.lastIndexOf("/");
  return i < 0 ? ROOT_FOLDER_ID : norm.slice(0, i);
}

/**
 * Absolute / UNC / root-anchored targets name something outside the vault and
 * cannot be attributed to any indexed folder — they go straight to the pseudo
 * bucket instead of synthesizing a phantom top-level directory.
 */
const ABSOLUTE_RE = /^([A-Za-z]:[\\/]|\\\\|\/)/;
export function isUnattributableTarget(target: string): boolean {
  return ABSOLUTE_RE.test(target.trim());
}

/** Original-casing folder label for a path (last folder segment; "Root" for root). */
function folderLabel(rawPath: string): string {
  const flat = rawPath.replace(/\\/g, "/").trim();
  const i = flat.lastIndexOf("/");
  if (i < 0) return "Root";
  const seg = flat.slice(0, i).split("/").filter(Boolean).pop();
  return seg || "Root";
}

/** Options for {@link buildFolderGraph}. */
export interface BuildFolderGraphOptions {
  /**
   * Optional target resolver bound to the metadata index. Given a raw target
   * and its source path, it returns the resolved vault path or null. When it
   * resolves to a known note, that note's folder owns the target; otherwise the
   * layer falls back to plain path normalization against the note set.
   */
  resolveTarget?: (target: string, sourcePath: string) => string | null;
}

/**
 * Build the folder graph from the plain graph nodes + classified report entries.
 * Does not mutate the inputs.
 *
 * Only resolved notes become docs; unresolved ghost nodes are not folder
 * members. References whose target resolves to a known note are attributed to
 * that note's folder; everything else goes to the pseudo bucket.
 */
export function buildFolderGraph(
  notes: readonly GraphNode[],
  entries: readonly FolderEntry[],
  opts: BuildFolderGraphOptions = {},
): FolderGraph {
  const folders = new Map<string, FolderNode>();
  const docs = new Map<string, FolderDoc>();
  const noteKeys = new Set<string>();

  // Synthetic vault root.
  folders.set(ROOT_FOLDER_ID, {
    id: ROOT_FOLDER_ID,
    label: "Root",
    depth: 0,
    parent: null,
    childFolders: [],
    docs: [],
    docCount: 0,
    pseudo: false,
  });
  // Pseudo bucket for unattributable targets.
  folders.set(PSEUDO_FOLDER_ID, {
    id: PSEUDO_FOLDER_ID,
    label: "Unattributable",
    depth: 0,
    parent: null,
    childFolders: [],
    docs: [],
    docCount: 0,
    pseudo: true,
  });

  const ensureFolder = (key: string, rawPath: string): FolderNode => {
    const existing = folders.get(key);
    if (existing) return existing;
    const segs = key.split("/");
    const parentKey = segs.length > 1 ? segs.slice(0, -1).join("/") : ROOT_FOLDER_ID;
    const parent = ensureFolder(parentKey, rawPath);
    const node: FolderNode = {
      id: key,
      label: folderLabel(rawPath),
      depth: parent.depth + 1,
      parent: parent.id,
      childFolders: [],
      docs: [],
      docCount: 0,
      pseudo: false,
    };
    parent.childFolders.push(key);
    folders.set(key, node);
    return node;
  };

  for (const note of notes) {
    if (!note.resolved) continue;
    const key = normalizePath(note.id);
    noteKeys.add(key);
    const folderKey = folderOfPath(note.id);
    const folder = ensureFolder(folderKey, note.id);
    const doc: FolderDoc = {
      id: note.id,
      label: note.label,
      degree: note.degree,
      folder: folderKey,
    };
    docs.set(note.id, doc);
    folder.docs.push(note.id);
    folder.docCount += 1;
  }

  const noteIdByKey = new Map<string, string>();
  for (const note of notes) {
    if (!note.resolved) continue;
    noteIdByKey.set(normalizePath(note.id), note.id);
  }

  // Resolve a raw target to an indexed note id. Order: injected resolver, then a
  // vault-relative direct match, then a source-folder-relative match (a vault
  // absolute-style target must not be forced onto the source folder).
  const resolveNote = (entry: FolderEntry): string | null => {
    const resolved = opts.resolveTarget?.(entry.target, entry.sourcePath) ?? null;
    if (resolved !== null) {
      const key = normalizePath(resolved);
      if (noteKeys.has(key)) return noteIdByKey.get(key) ?? null;
    }
    const direct = normalizePath(entry.target);
    if (noteKeys.has(direct)) return noteIdByKey.get(direct) ?? null;
    const sourceDir = folderOfPath(entry.sourcePath);
    const joined = normalizePath(
      sourceDir === ROOT_FOLDER_ID ? entry.target : `${sourceDir}/${entry.target}`,
    );
    if (noteKeys.has(joined)) return noteIdByKey.get(joined) ?? null;
    return null;
  };

  // Resolve a raw target to a known-note folder key, or the pseudo bucket.
  const targetFolderKey = (entry: FolderEntry, resolvedId: string | null): string => {
    // Undecidable-by-grammar references (undefined attribute, rejected escape,
    // dynamic/ambiguous id) and absolute / UNC / root-anchored targets cannot name
    // a folder — straight to the pseudo bucket.
    if (entry.status === "unresolved" || isUnattributableTarget(entry.target)) {
      return PSEUDO_FOLDER_ID;
    }
    if (resolvedId !== null) return folderOfPath(normalizePath(resolvedId));

    // A broken target that carries a path segment names a folder: attach to the
    // inferred owning folder only when that folder actually exists; otherwise the
    // reference stays in the pseudo bucket. A basename-only target has no folder.
    if (entry.target.includes("/")) {
      const vaultPrefix = folderOfPath(normalizePath(entry.target));
      if (folders.has(vaultPrefix)) return vaultPrefix;
      const sourceDir = folderOfPath(entry.sourcePath);
      const sourcePrefix = folderOfPath(
        normalizePath(sourceDir === ROOT_FOLDER_ID ? entry.target : `${sourceDir}/${entry.target}`),
      );
      if (folders.has(sourcePrefix)) return sourcePrefix;
    }
    return PSEUDO_FOLDER_ID;
  };

  const refs: FolderRef[] = [];
  for (const entry of entries) {
    const sourceKey = folderOfPath(entry.sourcePath);
    if (!folders.has(sourceKey)) continue; // source not an indexed note — skip
    const resolvedId = resolveNote(entry);
    refs.push({
      source: entry.sourcePath,
      sourceFolder: sourceKey,
      target: resolvedId,
      targetFolder: targetFolderKey(entry, resolvedId),
      status: entry.status,
    });
  }

  return { folders, docs, refs, pseudoId: PSEUDO_FOLDER_ID };
}

/** Which folders/docs the LOD pass draws for a given fold state. */
export interface FolderVisibility {
  visibleFolders: ReadonlySet<string>;
  visibleDocs: ReadonlySet<string>;
  /** Hidden folder → nearest visible ancestor (for depth-cap roll-up). */
  rollup: ReadonlyMap<string, string>;
}

export interface SelectVisibleOptions {
  /** Folders the user folded; their whole subtree is hidden (root never folds). */
  collapsed: ReadonlySet<string>;
  /** Max folder depth shown (root = 0, top-level folders = 1). */
  depthCap: number;
}

/**
 * Decide the visible folder/doc set under the node-level LOD rule:
 *
 * - an unfolded folder shows its direct docs and its direct child folders;
 * - a folded folder draws only itself — its child folders and docs are hidden;
 * - folders deeper than `depthCap` are not descended into;
 * - the pseudo bucket appears only when it actually carries an edge;
 * - a hidden folder's references roll up to its nearest visible ancestor so the
 *   folded view never silently drops a cross-folder count.
 */
export function selectVisible(
  graph: FolderGraph,
  opts: SelectVisibleOptions,
): FolderVisibility {
  const { collapsed, depthCap } = opts;
  const visibleFolders = new Set<string>();
  const queue: string[] = [ROOT_FOLDER_ID];

  while (queue.length > 0) {
    const id = queue.shift() as string;
    const folder = graph.folders.get(id);
    if (!folder || visibleFolders.has(id)) continue;
    visibleFolders.add(id);
    if (id !== ROOT_FOLDER_ID && collapsed.has(id)) continue;
    if (folder.depth >= depthCap) continue; // children would exceed the cap
    for (const child of folder.childFolders) queue.push(child);
  }

  // The pseudo bucket is a special terminal node: it joins the visible set only
  // when some edge actually points into or out of it.
  const pseudoActive = graph.refs.some((r) => r.targetFolder === graph.pseudoId);
  if (pseudoActive) visibleFolders.add(graph.pseudoId);

  const visibleDocs = new Set<string>();
  for (const id of visibleFolders) {
    const folder = graph.folders.get(id);
    if (!folder) continue;
    if (id !== ROOT_FOLDER_ID && collapsed.has(id)) continue;
    for (const doc of folder.docs) visibleDocs.add(doc);
  }

  // Nearest visible ancestor roll-up for every folder (visible folders map to
  // themselves; the pseudo bucket maps to itself when active). If the walk
  // exhausts the guard or lands on another hidden ancestor, fall back to the
  // root so an edge never stays pinned to an invisible endpoint.
  const rollup = new Map<string, string>();
  for (const id of graph.folders.keys()) {
    if (visibleFolders.has(id)) {
      rollup.set(id, id);
      continue;
    }
    let cur: string | null = id;
    let guard = 0;
    while (cur !== null && !visibleFolders.has(cur) && guard < 64) {
      cur = graph.folders.get(cur)?.parent ?? null;
      guard += 1;
    }
    rollup.set(id, cur !== null && visibleFolders.has(cur) ? cur : ROOT_FOLDER_ID);
  }

  return { visibleFolders, visibleDocs, rollup };
}

/** One end of a representative edge: a visible doc, or a visible folder node. */
export type FolderEndpoint =
  | { kind: "doc"; id: string }
  | { kind: "folder"; key: string };

/** An edge between the nodes a user can actually see, de-duplicated by pair. */
export interface RepresentativeEdge {
  source: FolderEndpoint;
  target: FolderEndpoint;
  status: FolderStatus;
  /** References folded into this visible edge. */
  count: number;
  /** Both ends are the same visible folder (a folded same-folder reference). */
  internal: boolean;
}

const endpointKey = (ep: FolderEndpoint): string =>
  ep.kind === "doc" ? `doc\u0000${ep.id}` : `folder\u0000${ep.key}`;

/**
 * Collapse every raw reference onto its visible representative:
 *
 * - doc → doc when both notes are rendered (expanded folders);
 * - doc → folder when the target sits inside a folded folder;
 * - folder → folder when both sides are folded;
 * - a reference that starts and ends in the same folded folder is `internal`
 *   (drawn as a loop on that folder node, and only when the internal toggle is on);
 * - a note pointing at itself counts as a same-folder reference, not a self-loop.
 *
 * Each reference contributes exactly once, so an aggregated folder edge and a
 * doc-level edge can never describe the same link twice.
 */
export function buildRepresentativeEdges(
  graph: FolderGraph,
  visibility: FolderVisibility,
  opts: { showInternal: boolean },
): RepresentativeEdge[] {
  const roll = (key: string): string => visibility.rollup.get(key) ?? ROOT_FOLDER_ID;
  const map = new Map<string, RepresentativeEdge>();

  const push = (source: FolderEndpoint, target: FolderEndpoint, status: FolderStatus) => {
    const internal =
      source.kind === "folder" &&
      target.kind === "folder" &&
      source.key === target.key &&
      source.key !== graph.pseudoId;
    if (internal && !opts.showInternal) return;
    const key = `${endpointKey(source)}\u0000${endpointKey(target)}\u0000${status}`;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      return;
    }
    map.set(key, { source, target, status, count: 1, internal });
  };

  const docEndpoint = (docId: string, folderKey: string): FolderEndpoint =>
    visibility.visibleDocs.has(docId)
      ? { kind: "doc", id: docId }
      : { kind: "folder", key: roll(folderKey) };

  for (const ref of graph.refs) {
    const source = docEndpoint(ref.source, ref.sourceFolder);
    // Compare normalized paths: the report path and the resolved note id can
    // differ in casing or separators, and a self-reference must stay a loop.
    if (ref.target !== null && normalizePath(ref.target) === normalizePath(ref.source)) {
      const key = roll(ref.sourceFolder);
      push({ kind: "folder", key }, { kind: "folder", key }, ref.status);
      continue;
    }
    const target: FolderEndpoint =
      ref.target !== null
        ? docEndpoint(ref.target, ref.targetFolder)
        : { kind: "folder", key: roll(ref.targetFolder) };
    push(source, target, ref.status);
  }

  return [...map.values()];
}

/** Stroke dash pattern for an aggregated edge, decided from its reference status. */
export type EdgeDash = "solid" | "dashed" | "dotted";
/** Colour tone an edge is drawn in; the palette resolves the actual colour. */
export type EdgeTone = "neutral" | "broken" | "unresolved";

/** Pure mapping from reference status to edge stroke style. Shared by the folder
 *  bridge/internal/doc edge rendering so the canvas and the unit tests agree. */
export function edgeStyleForStatus(status: FolderStatus): { dash: EdgeDash; tone: EdgeTone } {
  switch (status) {
    case "broken":
      return { dash: "dashed", tone: "broken" };
    case "unresolved":
      return { dash: "dotted", tone: "unresolved" };
    default:
      // resolved and anchor-missing: the target file exists, draw a neutral solid edge.
      return { dash: "solid", tone: "neutral" };
  }
}
