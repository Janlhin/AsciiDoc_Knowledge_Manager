/**
 * Issue #382 — read-only recent-modifications / change-review data layer.
 *
 * Sources from the existing vault index (`FileNode.mtime`) and excluded-files
 * patterns; never reads or writes note contents. `localStorage` holds only
 * UI preferences and one "last opened" timestamp per normalized vault path.
 *
 * Windows mtime stability: Rust reports `SystemTime` as fractional ms, while
 * FAT/exFAT/NTFS granularity ranges from 2s to 100ns. Normalising to integer ms
 * and grouping by the LOCAL calendar day (`YYYY-MM-DD`) keeps day buckets stable
 * across midnight and timezone offsets; ties on identical coarse mtimes are
 * broken by path so the order is deterministic.
 */
import { isExcluded } from "./excludedFiles";
import { isIndexable } from "./parsers/indexable";
import { Store } from "./store";
import type { FileNode, FolderNode, VaultNode } from "./types";
import { normalizeVaultPath } from "./workspaceKeys";

/** Settings key: number of days in the "recent N days" view; 0 = off.
 *  Shared with the issue-388 settings batch (PR-603), which owns the canonical
 *  definition of this key: same key, same default (14), same accepted range. */
export const RECENT_FILES_WINDOW_KEY = "geode.recentFilesWindowDays";
export const DEFAULT_RECENT_WINDOW_DAYS = 14;
/** Accepted range `{ min: 0, max: 365 }` — mirrors PR-603 issue388Settings. */
const RECENT_FILES_WINDOW_DAYS_MAX = 365;
const MODE_KEY = "geode.recentFilesMode";
/** Prefix for per-vault "last opened" timestamps: `<prefix><normalised vault path>`. */
export const RECENT_FILES_LAST_OPENED_PREFIX = "geode.recentFilesLastOpened:";
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Directory names that hold trash/backups/build output, never user notes. */
const IGNORED_DIRS: ReadonlySet<string> = new Set([
  "backup",
  "backups",
  "adkm-backups",
  "node_modules",
  "target",
]);

export type RecentFilesMode = "recent" | "since-last-open";

export interface RecentFileEntry {
  path: string;
  /** integer ms epoch (normalised from the raw FileNode.mtime) */
  mtime: number;
  /** local calendar day, `YYYY-MM-DD` */
  dayKey: string;
  /** local wall-clock time, `HH:MM` */
  clock: string;
}

export interface RecentFileGroup {
  dayKey: string;
  entries: RecentFileEntry[];
}

export interface CollectRecentFilesOptions {
  mode: RecentFilesMode;
  windowDays: number;
  /** Baseline for `since-last-open`; null means no previous timestamp recorded. */
  since: number | null;
  now: number;
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Round then clamp into the PR-603 accepted range [0, 365] (0 = off). */
function clampRecentWindowDays(raw: number): number {
  return Math.min(RECENT_FILES_WINDOW_DAYS_MAX, Math.max(0, Math.round(raw)));
}

function readWindowDays(): number {
  const raw = storageGet(RECENT_FILES_WINDOW_KEY);
  if (raw === null || raw.trim() === "") return DEFAULT_RECENT_WINDOW_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) ? clampRecentWindowDays(n) : DEFAULT_RECENT_WINDOW_DAYS;
}

export const recentFilesWindowDays = new Store<number>(readWindowDays());

export function setRecentFilesWindowDays(days: number): void {
  const clamped = Number.isFinite(days)
    ? clampRecentWindowDays(days)
    : DEFAULT_RECENT_WINDOW_DAYS;
  recentFilesWindowDays.set(clamped);
  storageSet(RECENT_FILES_WINDOW_KEY, String(clamped));
}

function readMode(): RecentFilesMode {
  return storageGet(MODE_KEY) === "since-last-open" ? "since-last-open" : "recent";
}

export const recentFilesMode = new Store<RecentFilesMode>(readMode());

export function setRecentFilesMode(mode: RecentFilesMode): void {
  recentFilesMode.set(mode);
  storageSet(MODE_KEY, mode);
}

/** Storage key holding the last-opened timestamp of one vault. */
export function lastOpenedKey(vaultPath: string | null | undefined): string {
  return RECENT_FILES_LAST_OPENED_PREFIX + (normalizeVaultPath(vaultPath) ?? "");
}

export function readLastOpenedAt(vaultPath: string | null | undefined): number | null {
  const raw = storageGet(lastOpenedKey(vaultPath));
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function writeLastOpenedAt(vaultPath: string | null | undefined, now: number): void {
  if (!Number.isFinite(now) || now <= 0) return;
  storageSet(lastOpenedKey(vaultPath), String(Math.trunc(now)));
}

const sessionBaselines = new Map<string, number | null>();

/** Returns the baseline for THIS session and stamps the current open for the next one. */
export function beginRecentFilesSession(
  vaultPath: string | null | undefined,
  now = Date.now(),
): number | null {
  const key = lastOpenedKey(vaultPath);
  let baseline = sessionBaselines.get(key);
  if (baseline === undefined) {
    baseline = readLastOpenedAt(vaultPath);
    writeLastOpenedAt(vaultPath, now);
    sessionBaselines.set(key, baseline);
  }
  return baseline;
}

/** Test-only: forget cached per-session baselines. */
export function resetRecentFilesSession(): void {
  sessionBaselines.clear();
}

/** Normalise Windows / fractional mtime to integer ms; missing/invalid → null. */
export function normalizeMtime(mtime: number | undefined): number | null {
  if (typeof mtime !== "number" || !Number.isFinite(mtime) || mtime <= 0) return null;
  return Math.trunc(mtime);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local calendar day key; stable across Windows mtime precision and UTC offsets. */
export function dayKeyOf(mtime: number): string {
  const d = new Date(Math.trunc(mtime));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local `HH:MM` display time. */
export function clockOf(mtime: number): string {
  const d = new Date(Math.trunc(mtime));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** True for trash / backup / dot / build directories and excludedFiles patterns. */
export function isRecentFilesPathIgnored(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (
    segments.some(
      (s, i) =>
        s.startsWith(".") ||
        (i < segments.length - 1 && IGNORED_DIRS.has(s.toLowerCase())),
    )
  ) {
    return true;
  }
  return isExcluded(normalized);
}

/** Build day-grouped, descending-mtime entries from the vault tree. Pure/read-only. */
export function collectRecentFiles(
  tree: FolderNode | null,
  opts: CollectRecentFilesOptions,
): RecentFileGroup[] {
  if (opts.mode === "recent" && opts.windowDays <= 0) return [];
  const cutoff =
    opts.mode === "recent" ? opts.now - opts.windowDays * DAY_MS : opts.since;
  if (cutoff === null) return [];

  const entries: RecentFileEntry[] = [];
  const walk = (node: VaultNode): void => {
    if (node.kind === "folder") {
      for (const child of node.children) walk(child);
      return;
    }
    const file: FileNode = node;
    const mtime = normalizeMtime(file.mtime);
    if (mtime === null || mtime < cutoff) return;
    if (!isIndexable(file.path) || isRecentFilesPathIgnored(file.path)) return;
    entries.push({
      path: file.path,
      mtime,
      dayKey: dayKeyOf(mtime),
      clock: clockOf(mtime),
    });
  };
  if (tree) walk(tree);

  entries.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
  const groups: RecentFileGroup[] = [];
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.dayKey === entry.dayKey) last.entries.push(entry);
    else groups.push({ dayKey: entry.dayKey, entries: [entry] });
  }
  return groups;
}
