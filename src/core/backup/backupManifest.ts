/**
 * Backup baseline manifest and change detection.
 *
 * A manifest records the fingerprint of every vault file at one backup
 * (path → mtime + size) and the chain link to the previous archive. The diff
 * classifies added / modified / removed / unchanged files against it.
 *
 * Issue #402 — differential backup chain: a manifest additionally says whether
 * its archive is a self-contained `full` baseline or an `incremental` link that
 * only carries added/modified files plus a `deleted` list. `baseline` names the
 * full archive a chain belongs to; `previous` is the archive this link applies
 * on top of. Legacy archives (no `kind`) parse as `full` roots. Incremental
 * archives also embed their manifest as `adkm-manifest.json` so a restore can
 * replay the chain from the archive bytes alone.
 */

export interface FileFingerprint {
  mtime: number;
  size: number;
}

export interface FileSnapshot extends FileFingerprint {
  path: string;
}

export type BackupKind = "full" | "incremental";

export interface BackupManifest {
  version: 1;
  baselineAt: number;
  /** Archive this manifest applies on top of; null for a chain root or legacy run. */
  previous: string | null;
  /** Full vault fingerprint at this archive (used as the next run's diff baseline). */
  files: Record<string, FileFingerprint>;
  /** `full` = self-contained archive; `incremental` = diff against `previous`. */
  kind: BackupKind;
  /** Chain root archive name for an incremental link; null otherwise. */
  baseline: string | null;
  /** Paths removed since `previous`; applied when replaying the chain. */
  deleted: string[];
}

export interface BackupDiff {
  added: string[];
  modified: string[];
  removed: string[];
  unchanged: string[];
}

export interface ManifestChainOptions {
  kind?: BackupKind;
  baseline?: string | null;
  deleted?: string[];
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.mtime === b.mtime && a.size === b.size;
}

/**
 * Diff the current vault snapshot against the previous baseline and build the
 * new manifest. `previousArchive` is the archive this one links to (chain
 * link), or null on a chain root.
 */
export function buildManifest(
  current: FileSnapshot[],
  prev: BackupManifest | null,
  now: number,
  previousArchive: string | null,
  chain?: ManifestChainOptions,
): { manifest: BackupManifest; diff: BackupDiff } {
  const files: Record<string, FileFingerprint> = {};
  const added: string[] = [];
  const modified: string[] = [];
  const unchanged: string[] = [];

  for (const snap of current) {
    files[snap.path] = { mtime: snap.mtime, size: snap.size };
    const old = prev?.files[snap.path];
    if (old === undefined) added.push(snap.path);
    else if (sameFingerprint(old, snap)) unchanged.push(snap.path);
    else modified.push(snap.path);
  }

  const removed: string[] = [];
  if (prev) {
    for (const path of Object.keys(prev.files)) {
      if (!(path in files)) removed.push(path);
    }
  }

  const diff: BackupDiff = {
    added: added.sort(),
    modified: modified.sort(),
    removed: removed.sort(),
    unchanged: unchanged.sort(),
  };
  const manifest: BackupManifest = {
    version: 1,
    baselineAt: now,
    previous: previousArchive,
    files,
    kind: chain?.kind ?? "full",
    baseline: chain?.baseline ?? null,
    deleted: [...(chain?.deleted ?? [])],
  };
  return { manifest, diff };
}

/** Serialize a manifest to its sidecar file text (written next to the archive). */
export function serializeManifest(manifest: BackupManifest): string {
  return JSON.stringify(manifest);
}

/** Parse a persisted manifest; returns null when missing or corrupt. */
export function parseManifest(text: string): BackupManifest | null {
  try {
    const raw = JSON.parse(text) as Partial<BackupManifest>;
    if (raw.version !== 1 || typeof raw.baselineAt !== "number" || typeof raw.files !== "object" || raw.files === null) {
      return null;
    }
    const files: Record<string, FileFingerprint> = {};
    for (const [path, fp] of Object.entries(raw.files)) {
      if (typeof fp !== "object" || fp === null) return null;
      files[path] = { mtime: Number(fp.mtime) || 0, size: Number(fp.size) || 0 };
    }
    return {
      version: 1,
      baselineAt: raw.baselineAt,
      previous: typeof raw.previous === "string" ? raw.previous : null,
      files,
      kind: raw.kind === "incremental" ? "incremental" : "full",
      baseline: typeof raw.baseline === "string" ? raw.baseline : null,
      deleted: Array.isArray(raw.deleted) ? raw.deleted.filter((p): p is string => typeof p === "string") : [],
    };
  } catch {
    return null;
  }
}
