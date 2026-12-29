/**
 * #324 P2: graph view snapshots (bookmarks).
 *
 * A snapshot stores the *view state* — mode, depth, directions, folder options,
 * forces, display toggles, filters and colour-group rules — so the user can
 * restore a working arrangement with one click. It deliberately captures NO
 * private topology: no node/edge lists, no note paths, no camera coordinates.
 *
 * Persistence is a single localStorage blob with a version tag. Corrupt or
 * oversized input degrades to an empty list rather than throwing; the list
 * and individual names are bounded so a bad blob can't blow up storage or the
 * settings list.
 */
import { DEFAULT_PREFS, type GraphPrefs } from "./graphPrefs";

/** Whitelisted prefs carried by a snapshot (everything else stays session-only). */
export interface SnapshotPrefs {
  mode: GraphPrefs["mode"];
  depth: number;
  outgoing: boolean;
  incoming: boolean;
  neighborLinks: boolean;
  folderDepth: number;
  folderInternal: boolean;
  folderHideEmpty: boolean;
  folderHidePseudo: boolean;
  showAll: boolean;
  forces: GraphPrefs["forces"];
  display: GraphPrefs["display"];
  filters: GraphPrefs["filters"];
  groups: GraphPrefs["groups"];
  groupRules: GraphPrefs["groupRules"];
}

export interface GraphSnapshot {
  id: string;
  name: string;
  /** epoch ms (clamped to a finite number) */
  createdAt: number;
  prefs: SnapshotPrefs;
}

interface SnapshotBlob {
  version: 1;
  snapshots: GraphSnapshot[];
}

const STORAGE_KEY = "geode.graphSnapshots";

/** Upper bound on stored snapshots. */
export const SNAPSHOTS_MAX = 20;
/** Upper bound on the serialized blob (256 KB) before it is rejected. */
export const SNAPSHOT_BLOB_MAX = 256 * 1024;
/** Display-name cap after trimming control characters. */
export const SNAPSHOT_NAME_MAX = 80;

const MODES = ["global", "local", "folder"] as const;

let snapshotSeq = 0;

/** Generate a stable-ish snapshot id. */
export function genSnapshotId(): string {
  snapshotSeq += 1;
  return `snap-${Date.now().toString(36)}-${snapshotSeq.toString(36)}`;
}

/** Strip control chars / collapse whitespace, trim to the name cap. */
export function sanitizeSnapshotName(name: string): string {
  const clean = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, SNAPSHOT_NAME_MAX);
}

/** Copy only the whitelisted view prefs into a snapshot payload. */
export function captureSnapshotPrefs(prefs: GraphPrefs): SnapshotPrefs {
  return {
    mode: prefs.mode,
    depth: prefs.depth,
    outgoing: prefs.outgoing,
    incoming: prefs.incoming,
    neighborLinks: prefs.neighborLinks,
    folderDepth: prefs.folderDepth,
    folderInternal: prefs.folderInternal,
    folderHideEmpty: prefs.folderHideEmpty,
    folderHidePseudo: prefs.folderHidePseudo,
    showAll: prefs.showAll,
    forces: { ...prefs.forces },
    display: { ...prefs.display },
    filters: { ...prefs.filters },
    groups: prefs.groups.map((g) => ({ ...g })),
    groupRules: prefs.groupRules.map((r) => ({ ...r })),
  };
}

/** Coerce one raw entry; null when malformed enough to be unusable. */
function coerceSnapshot(raw: unknown): GraphSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== "string" || !s.id.trim()) return null;
  const name = sanitizeSnapshotName(typeof s.name === "string" ? s.name : "");
  if (!name) return null;
  if (typeof s.createdAt !== "number" || !Number.isFinite(s.createdAt)) return null;
  const rawPrefs = s.prefs as Record<string, unknown> | undefined;
  if (!rawPrefs || typeof rawPrefs !== "object") return null;
  if (!MODES.includes(rawPrefs.mode as GraphPrefs["mode"])) return null;
  const merged: GraphPrefs = {
    ...DEFAULT_PREFS,
    ...rawPrefs,
    forces: { ...DEFAULT_PREFS.forces, ...(rawPrefs.forces ?? {}) },
    display: { ...DEFAULT_PREFS.display, ...(rawPrefs.display ?? {}) },
    filters: { ...DEFAULT_PREFS.filters, ...(rawPrefs.filters ?? {}) },
    groups: Array.isArray(rawPrefs.groups) ? (rawPrefs.groups as GraphPrefs["groups"]) : [],
    groupRules: Array.isArray(rawPrefs.groupRules)
      ? (rawPrefs.groupRules as GraphPrefs["groupRules"])
      : [],
  };
  return {
    id: s.id,
    name,
    createdAt: s.createdAt,
    prefs: captureSnapshotPrefs(merged),
  };
}

/** Parse a persisted blob; corrupt / oversized input → empty list (never throws). */
export function parseSnapshots(raw: string | null): GraphSnapshot[] {
  if (!raw) return [];
  try {
    if (raw.length > SNAPSHOT_BLOB_MAX) return [];
    const blob = JSON.parse(raw) as Partial<SnapshotBlob>;
    if (!blob || !Array.isArray(blob.snapshots)) return [];
    return blob.snapshots
      .map(coerceSnapshot)
      .filter((s): s is GraphSnapshot => s !== null)
      .slice(0, SNAPSHOTS_MAX);
  } catch {
    return [];
  }
}

/** Read snapshots from localStorage; storage unavailable → empty list. */
export function loadSnapshots(): GraphSnapshot[] {
  try {
    return parseSnapshots(localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

/** Persist the list; silently drop on quota / unavailable storage. */
export function persistSnapshots(list: readonly GraphSnapshot[]): void {
  try {
    const blob: SnapshotBlob = { version: 1, snapshots: [...list].slice(0, SNAPSHOTS_MAX) };
    const text = JSON.stringify(blob);
    if (text.length > SNAPSHOT_BLOB_MAX) return;
    localStorage.setItem(STORAGE_KEY, text);
  } catch {
    /* storage unavailable — fine */
  }
}

/**
 * Add a snapshot. Returns the next list and the created snapshot, or
 * `error: "full"` when at the cap (no mutation).
 */
export function createSnapshot(
  list: readonly GraphSnapshot[],
  name: string,
  prefs: GraphPrefs,
): { list: GraphSnapshot[]; snapshot: GraphSnapshot } | { list: GraphSnapshot[]; error: "full" } {
  const clean = sanitizeSnapshotName(name);
  if (!clean || list.length >= SNAPSHOTS_MAX) return { list: [...list], error: "full" };
  const snapshot: GraphSnapshot = {
    id: genSnapshotId(),
    name: clean,
    createdAt: Date.now(),
    prefs: captureSnapshotPrefs(prefs),
  };
  return { list: [...list, snapshot], snapshot };
}

/** Rename a snapshot by id (empty name → no-op). */
export function renameSnapshot(
  list: readonly GraphSnapshot[],
  id: string,
  name: string,
): GraphSnapshot[] {
  const clean = sanitizeSnapshotName(name);
  if (!clean) return [...list];
  return list.map((s) => (s.id === id ? { ...s, name: clean } : s));
}

/** Delete a snapshot by id. */
export function deleteSnapshot(list: readonly GraphSnapshot[], id: string): GraphSnapshot[] {
  return list.filter((s) => s.id !== id);
}
