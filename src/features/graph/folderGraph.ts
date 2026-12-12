/**
 * Folder-aggregated graph — pure build layer for the canvas graph's "folder" mode.
 *
 * Folders become first-class containers; notes become child docs inside them.
 * Cross-folder references are grouped by (sourceFolder, targetFolder, status)
 * with a count; same-folder references are flagged internal. References whose
 * target cannot be attributed to a folder (undefined attribute placeholder,
 * rejected/escaped target, dynamic id, or a missing note) land in a dedicated
 * pseudo bucket — they are NOT silently counted as broken links.
 *
 * Three-state authority: this layer never re-judges a reference. Statuses arrive
 * already classified from the shared reference report (`ReferenceReport`); this
 * module only attributes them to folders and aggregates counts.
 *
 * No I/O, no app singletons, no rendering — fully unit-testable off the Tauri
 * runtime.
 */
import type { GraphNode, LinkRefStatus } from "@core/types";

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

/** A note living inside a folder container. */
export interface FolderDoc {
  /** Note path (graph node id). */
  id: string;
  label: string;
  degree: number;
  /** Normalized folder key; "" = vault root. */
  folder: string;
}

/** A folder container node in the aggregated graph. */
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

/** An aggregated folder→folder link. */
export interface FolderLink {
  source: string;
  target: string;
  status: FolderStatus;
  /** Number of references folded into this aggregated edge. */
  count: number;
  /** Both endpoints are the same real folder (same-folder internal reference). */
  internal: boolean;
}

export interface FolderGraph {
  folders: Map<string, FolderNode>;
  docs: Map<string, FolderDoc>;
  links: FolderLink[];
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
 * Build the folder-aggregated graph from the plain graph nodes + classified
 * report entries. Does not mutate the inputs.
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

  // Resolve a raw target to a known-note folder key, or null when unattributable.
  const targetFolderKey = (entry: FolderEntry): string => {
    // Undecidable-by-grammar references (undefined attribute, rejected escape,
    // dynamic/ambiguous id) cannot name a folder — straight to the pseudo bucket.
    if (entry.status === "unresolved") return PSEUDO_FOLDER_ID;

    const resolved = opts.resolveTarget?.(entry.target, entry.sourcePath) ?? null;
    const resolvedKey = resolved !== null ? normalizePath(resolved) : null;
    if (resolvedKey !== null && noteKeys.has(resolvedKey)) {
      return folderOfPath(resolvedKey);
    }

    // Fall back to joining the raw target onto the source folder and matching
    // against the normalized note set (plain relative-path links).
    const sourceDir = folderOfPath(entry.sourcePath);
    const joined = normalizePath(
      sourceDir === ROOT_FOLDER_ID ? entry.target : `${sourceDir}/${entry.target}`,
    );
    if (joined && noteKeys.has(joined)) return folderOfPath(joined);

    // Broken (missing/deleted) target or an unresolvable target: no folder owns
    // it. The edge keeps its own status (broken dashed), but the target sits in
    // the pseudo bucket rather than being judged a folder-to-folder broken link.
    return PSEUDO_FOLDER_ID;
  };

  const linkMap = new Map<string, FolderLink>();
  const pushLink = (source: string, target: string, status: FolderStatus) => {
    const internal = source !== PSEUDO_FOLDER_ID && source === target;
    const mapKey = `${source}\u0000${target}\u0000${status}`;
    const existing = linkMap.get(mapKey);
    if (existing) {
      existing.count += 1;
      return;
    }
    linkMap.set(mapKey, { source, target, status, count: 1, internal });
  };

  for (const entry of entries) {
    const sourceKey = folderOfPath(entry.sourcePath);
    if (!folders.has(sourceKey)) continue; // source not an indexed note — skip
    const targetKey = targetFolderKey(entry);
    pushLink(sourceKey, targetKey, entry.status);
  }

  return { folders, docs, links: [...linkMap.values()], pseudoId: PSEUDO_FOLDER_ID };
}

/** Which folders/docs the LOD pass draws for a given collapse state. */
export interface FolderVisibility {
  visibleFolders: ReadonlySet<string>;
  visibleDocs: ReadonlySet<string>;
}

export interface SelectVisibleOptions {
  /** Folders the user collapsed; their whole subtree is hidden. */
  collapsed: ReadonlySet<string>;
  /** Max folder depth shown (root = 0, top-level folders = 1). */
  depthCap: number;
}

/**
 * Decide the visible folder/doc set under the forced LOD rule:
 *
 * - a collapsed folder draws only itself — its child folders and docs are hidden;
 * - folders deeper than `depthCap` are not descended into;
 * - docs belong only to their direct folder (subfolder docs show with the subfolder).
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

  const visibleDocs = new Set<string>();
  for (const id of visibleFolders) {
    const folder = graph.folders.get(id);
    if (!folder) continue;
    if (id !== ROOT_FOLDER_ID && collapsed.has(id)) continue;
    for (const doc of folder.docs) visibleDocs.add(doc);
  }

  return { visibleFolders, visibleDocs };
}

/**
 * Split aggregated links into folder-level bridge edges and same-folder internal
 * edges, keeping only endpoints that are visible in the given LOD pass. Pure
 * helper for the render layer.
 */
export function splitVisibleLinks(
  graph: FolderGraph,
  visibility: FolderVisibility,
  showInternal: boolean,
): { bridge: FolderLink[]; internal: FolderLink[] } {
  const bridge: FolderLink[] = [];
  const internal: FolderLink[] = [];
  for (const link of graph.links) {
    if (!visibility.visibleFolders.has(link.source)) continue;
    if (!visibility.visibleFolders.has(link.target)) continue;
    if (link.internal) {
      if (showInternal) internal.push(link);
    } else {
      bridge.push(link);
    }
  }
  return { bridge, internal };
}
