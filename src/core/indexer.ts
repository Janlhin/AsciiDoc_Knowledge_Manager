/**
 * Keeps the Rust search index (T-039) in step with the vault.
 *
 * The contract is one-way: the vault is the source of truth, the index is a
 * derived store that may be dropped at any time. Consequences enforced here:
 *
 *  - backfill runs *after* first paint and yields between notes, so it never
 *    competes with startup rendering (the thing T-027/T-028 were fighting);
 *  - unchanged files are skipped by mtime/size, so a warm start does no parsing;
 *  - every event handler is fire-and-forget: a failed index write must not
 *    surface as a failed save.
 */
import type { EventBus } from "./events";
import type { MetadataIndex } from "./metadata";
import { isIndexable } from "./parsers/indexable";
import { Store } from "./store";
import type { FileNode, NoteMetadata } from "./types";
import type { Vault } from "./vault";
import {
  indexClose,
  indexKnown,
  indexOpen,
  indexRemove,
  indexRemovePrefix,
  indexRename,
  indexRenamePrefix,
  indexSearch,
  indexUpsert,
  type IndexedNote,
  type IndexSearchHit,
} from "@core/search/searchIndex";

/** Enough context to index, without depending on the app bundle (layering). */
export interface IndexHost {
  vault: Vault;
  metadata: MetadataIndex;
  events: EventBus;
}

/** A 20 MB note would cost more to index than it can ever return. */
const MAX_BODY_CHARS = 400_000;

/** Files handled per animation frame during backfill. */
const BACKFILL_CHUNK = 8;

/**
 * Issue #404: observable backfill progress. `processed` counts indexable notes
 * examined so far (unchanged-skipped ones included) out of `total`; `written`
 * counts notes actually upserted.
 */
export interface IndexProgressState {
  active: boolean;
  processed: number;
  total: number;
  written: number;
}

export const IDLE_INDEX_PROGRESS: IndexProgressState = {
  active: false,
  processed: 0,
  total: 0,
  written: 0,
};

/** Status-bar progress snapshot. Published at most once per
 *  `INDEX_PROGRESS_THROTTLE_MS` (plus the forced start/finish frames) so a
 *  647-note backfill never re-renders the UI at every 8-note chunk. */
export const indexProgress = new Store<IndexProgressState>({ ...IDLE_INDEX_PROGRESS });

export const INDEX_PROGRESS_THROTTLE_MS = 250;

let started = false;
let activeVault: string | null = null;
/** Monotonic run id: a superseded sync must not publish or clear progress. */
let progressRun = 0;
let lastProgressPublishAt = Number.NEGATIVE_INFINITY;

/** §9.2: cooperative cancel for a running backfill/rebuild. Raised on vault
 *  switch (and available to the host for window teardown / a future cancel
 *  command); the sync loop checks between notes and stops. Index writes are
 *  per-row and idempotent, so stopping mid-run leaves no half-written batch —
 *  the next sync resumes from where it stopped and converges. */
let cancelRequested = false;

/** Request any running `syncSearchIndex` to stop after the current note.
 *  Also clears the status-bar progress right away so the cancel affordance
 *  reacts immediately; the loop's final publish keeps it hidden. */
export function cancelSearchIndex(): void {
  cancelRequested = true;
  const current = indexProgress.get();
  if (current.active) indexProgress.set({ ...current, active: false });
}

/** Clear the cancel flag before starting a fresh sync (new vault / manual rebuild). */
export function resetSearchIndexCancel(): void {
  cancelRequested = false;
}

/** `path -> parsed metadata` restored from the persisted index. */
type HydrationRows = Map<string, { mtime: number; size: number; meta: NoteMetadata }>;

/**
 * Boot hydration is a race by nature: MetadataIndex subscribes to
 * `vault:changed(load)` in its *constructor* and rebuilds there, while React
 * (and therefore `startSearchIndex`) mounts later. Priming this cache during
 * bootstrap makes that first rebuild a pure in-memory read — no IPC, no chance
 * for the load handler's `indexClose()` to close the connection underneath it.
 */
let hydrationCache: { vaultPath: string; rows: HydrationRows } | null = null;

async function readHydration(host: IndexHost, vaultPath: string): Promise<HydrationRows> {
  const rows: HydrationRows = new Map();
  if (!(await openFor(host))) return rows;
  for (const row of await indexKnown()) {
    if (row.meta === "") continue;
    try {
      rows.set(row.path, {
        mtime: row.mtime,
        size: row.size,
        meta: JSON.parse(row.meta) as NoteMetadata,
      });
    } catch {
      /* corrupt row — the file falls back to being read and parsed */
    }
  }
  hydrationCache = { vaultPath, rows };
  return rows;
}

/** Install (or reinstall) the hydrator. Idempotent. */
export function installIndexHydration(host: IndexHost): void {
  host.metadata.setHydrator(async () => {
    const vaultPath = host.vault.getVaultPath();
    if (vaultPath === null) return new Map();
    if (hydrationCache !== null && hydrationCache.vaultPath === vaultPath) {
      return hydrationCache.rows;
    }
    // A different vault was opened at runtime: read that vault's rows instead
    // of ever handing the previous vault's metadata to rebuildAll().
    return readHydration(host, vaultPath);
  });
}

/**
 * Bootstrap hook — call BEFORE the first `vault.load()`. Returns how many rows
 * are available for the warm start. Failures are non-fatal: an empty map simply
 * means the normal read+parse path runs.
 */
export async function primeIndexHydration(host: IndexHost): Promise<number> {
  installIndexHydration(host);
  const vaultPath = host.vault.getVaultPath();
  if (vaultPath === null) return 0;
  return (await readHydration(host, vaultPath)).size;
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

function indexable(files: FileNode[]): FileNode[] {
  return files.filter((f) => isIndexable(f.path));
}

/** Build the payload Rust stores. Title is the basename (no frontmatter parsing
 *  on the Rust side); body is the raw text, trimmed to the size cap. */
async function toIndexedNote(
  host: IndexHost,
  file: FileNode,
): Promise<IndexedNote | null> {
  let text: string;
  try {
    text = await host.vault.read(file.path);
  } catch {
    return null; // vanished between listing and read — the next sync removes it
  }
  const meta = host.metadata.getMetadata(file.path);
  return {
    path: file.path,
    title: file.basename,
    body: text.length > MAX_BODY_CHARS ? text.slice(0, MAX_BODY_CHARS) : text,
    tags: meta?.tags?.map((t) => t.tag) ?? [],
    links: meta?.links?.map((l) => l.target) ?? [],
    mtime: file.mtime ?? 0,
    size: file.size ?? text.length,
    // Whole metadata, so a warm start can restore it without reading the file.
    meta: meta === undefined ? "" : JSON.stringify(meta),
  };
}

async function indexOne(host: IndexHost, file: FileNode): Promise<void> {
  const note = await toIndexedNote(host, file);
  if (note !== null) await indexUpsert(note);
}

/**
 * Reconcile the index with the vault: drop rows for vanished files, then upsert
 * new/changed ones in chunks. Returns the number of notes written.
 */
export async function syncSearchIndex(host: IndexHost): Promise<number> {
  const files = indexable(host.vault.getFiles());
  const known = new Map((await indexKnown()).map((k) => [k.path, k]));

  const present = new Set(files.map((f) => f.path));
  const vanished = [...known.keys()].filter((path) => !present.has(path));
  if (vanished.length > 0) await indexRemove(vanished);

  const total = files.length;
  const run = ++progressRun;
  let processed = 0;
  let written = 0;
  lastProgressPublishAt = Date.now();
  if (total > 0 && !cancelRequested) {
    indexProgress.set({ active: true, processed: 0, total, written: 0 });
  } else {
    indexProgress.set({ ...IDLE_INDEX_PROGRESS });
  }
  /** Throttled publish: at most one snapshot per interval while running. */
  const publish = (): void => {
    if (run !== progressRun) return; // superseded by a newer sync
    if (cancelRequested) return; // cancelling: never re-light the bar
    const now = Date.now();
    if (now - lastProgressPublishAt < INDEX_PROGRESS_THROTTLE_MS) return;
    lastProgressPublishAt = now;
    indexProgress.set({ active: true, processed, total, written });
  };

  let sinceYield = 0;
  for (const file of files) {
    if (cancelRequested) break; // §9.2: stop cooperatively; rows so far are committed
    processed += 1;
    const prev = known.get(file.path);
    // 1s slack: FAT/exFAT timestamps are coarse, and a false "unchanged" only
    // costs a stale excerpt, while a false "changed" costs a full re-parse.
    if (
      prev !== undefined &&
      file.mtime !== undefined &&
      Math.abs(prev.mtime - file.mtime) < 1000 &&
      (file.size === undefined || prev.size === file.size)
    ) {
      publish();
      continue;
    }
    await indexOne(host, file);
    written += 1;
    publish();
    if (++sinceYield >= BACKFILL_CHUNK) {
      sinceYield = 0;
      await yieldToUi();
    }
  }
  if (run === progressRun) {
    indexProgress.set({ active: false, processed, total, written });
  }
  return written;
}

/** Index-backed search. Returns null when no index is open (caller falls back). */
export async function searchIndexed(
  query: string,
  limit = 50,
): Promise<IndexSearchHit[] | null> {
  if (activeVault === null) return null;
  return indexSearch(query, limit);
}

async function openFor(host: IndexHost): Promise<boolean> {
  const vaultPath = host.vault.getVaultPath();
  if (vaultPath === null) return false;
  const stats = await indexOpen(vaultPath);
  if (stats === null) return false;
  activeVault = vaultPath;
  return true;
}

/**
 * Wire the index to a vault. Safe to call more than once: the first call owns
 * the subscriptions, later calls only re-open for the current vault.
 */
export function startSearchIndex(host: IndexHost): void {
  if (started) return;
  started = true;

  // Subscribe first: the app mounts before a vault is open, so the initial
  // open() below is allowed to fail — `vault:changed` retries it.
  host.events.on("file:modified", ({ path }) => void reindexPath(host, path));
  host.events.on("file:created", ({ path }) => void reindexPath(host, path));
  host.events.on("file:deleted", ({ path }) => {
    // A deleted folder arrives as one path; both calls are cheap and idempotent.
    void indexRemove([path]);
    void indexRemovePrefix(path);
  });
  host.events.on("file:renamed", ({ oldPath, newPath }) => {
    void indexRename(oldPath, newPath);
    void indexRenamePrefix(oldPath, newPath);
  });
  host.events.on("vault:changed", ({ reason }) => {
    if (reason !== "load") return;
    void (async () => {
      // §9.2: stop any in-flight backfill bound to the previous vault before
      // tearing its connection down; the new vault's sync starts uncancelled.
      cancelSearchIndex();
      const target = host.vault.getVaultPath();
      // At boot primeIndexHydration() has already opened this exact vault;
      // closing it here would race the hydrator's indexKnown() read.
      if (target !== activeVault) {
        hydrationCache = null;
        await indexClose();
        activeVault = null;
        if (!(await openFor(host))) return;
      }
      resetSearchIndexCancel();
      await syncSearchIndex(host);
    })();
  });

  // The hydrator itself was installed during bootstrap (see
  // primeIndexHydration). Re-installing is harmless and covers browser/dev
  // boot paths that never went through main.tsx's startup hook.
  installIndexHydration(host);

  // Backfill after the first frame, so opening a vault paints before touching
  // disk. A warm start skips every unchanged note and finishes almost instantly.
  void (async () => {
    await yieldToUi();
    resetSearchIndexCancel();
    if (await openFor(host)) await syncSearchIndex(host);
  })();
}

async function reindexPath(host: IndexHost, path: string): Promise<void> {
  const file = host.vault.getFiles().find((f) => f.path === path);
  if (file === undefined) {
    await indexRemove([path]);
    return;
  }
  if (!isIndexable(file.path)) return;
  await indexOne(host, file);
}
