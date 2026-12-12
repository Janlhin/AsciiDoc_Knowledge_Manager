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

/** A doc→doc reference kept for the expanded LOD pass (both endpoints are notes). */
export interface FolderDocLink {
  source: string;
  target: string;
  status: FolderStatus;
  count: number;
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

export interface FolderGraph {
  folders: Map<string, FolderNode>;
  docs: Map<string, FolderDoc>;
  links: FolderLink[];
  /** Doc-level references between indexed notes (expanded-view detail edges). */
  docLinks: FolderDocLink[];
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

  const docLinkMap = new Map<string, FolderDocLink>();
  const pushDocLink = (source: string, target: string, status: FolderStatus) => {
    const mapKey = `${source}\u0000${target}\u0000${status}`;
    const existing = docLinkMap.get(mapKey);
    if (existing) {
      existing.count += 1;
      return;
    }
    docLinkMap.set(mapKey, { source, target, status, count: 1 });
  };

  for (const entry of entries) {
    const sourceKey = folderOfPath(entry.sourcePath);
    if (!folders.has(sourceKey)) continue; // source not an indexed note — skip
    const resolvedId = resolveNote(entry);
    const targetKey = targetFolderKey(entry, resolvedId);
    pushLink(sourceKey, targetKey, entry.status);
    if (resolvedId !== null && resolvedId !== entry.sourcePath) {
      pushDocLink(entry.sourcePath, resolvedId, entry.status);
    }
  }

  return {
    folders,
    docs,
    links: [...linkMap.values()],
    docLinks: [...docLinkMap.values()],
    pseudoId: PSEUDO_FOLDER_ID,
  };
}

/** Which folders/docs the LOD pass draws for a given collapse state. */
export interface FolderVisibility {
  visibleFolders: ReadonlySet<string>;
  visibleDocs: ReadonlySet<string>;
  /** Hidden folder → nearest visible ancestor (for depth-cap roll-up). */
  rollup: ReadonlyMap<string, string>;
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
 * - docs belong only to their direct folder (subfolder docs show with the subfolder);
 * - the pseudo bucket appears only when it actually carries an edge;
 * - a hidden folder's references roll up to its nearest visible ancestor so the
 *   collapsed view never silently drops a cross-folder count.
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
  const pseudoActive = graph.links.some(
    (l) => l.source === graph.pseudoId || l.target === graph.pseudoId,
  );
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

/**
 * Split aggregated links into folder-level bridge edges and same-folder internal
 * edges, keeping only endpoints visible in the given LOD pass. Hidden endpoints
 * roll up to their nearest visible ancestor; counts are re-aggregated after the
 * roll-up so collapsed subfolders do not lose references. Doc-level detail edges
 * are returned separately for the expanded view.
 */
export function splitVisibleLinks(
  graph: FolderGraph,
  visibility: FolderVisibility,
  showInternal: boolean,
): { bridge: FolderLink[]; internal: FolderLink[]; doc: FolderDocLink[] } {
  const bridgeMap = new Map<string, FolderLink>();
  const internalMap = new Map<string, FolderLink>();

  const roll = (folderId: string): string => visibility.rollup.get(folderId) ?? folderId;

  for (const link of graph.links) {
    const rs = roll(link.source);
    const rt = roll(link.target);
    if (!visibility.visibleFolders.has(rs) || !visibility.visibleFolders.has(rt)) continue;
    const internal = rs !== graph.pseudoId && rs === rt;
    const map = internal ? internalMap : bridgeMap;
    const mapKey = `${rs}\u0000${rt}\u0000${link.status}`;
    const existing = map.get(mapKey);
    if (existing) {
      existing.count += link.count;
    } else {
      map.set(mapKey, { source: rs, target: rt, status: link.status, count: link.count, internal });
    }
  }

  const doc: FolderDocLink[] = [];
  for (const link of graph.docLinks) {
    if (!visibility.visibleDocs.has(link.source)) continue;
    if (!visibility.visibleDocs.has(link.target)) continue;
    doc.push(link);
  }

  const internal = showInternal ? [...internalMap.values()] : [];
  return { bridge: [...bridgeMap.values()], internal, doc };
}
