/**
 * Backup baseline manifest and change detection (conservative tier).
 *
 * A manifest records the fingerprint of every vault file at one backup
 * (path → mtime + size) and the chain link to the previous baseline. The diff
 * classifies added / modified / removed / unchanged files against it.
 *
 * Conservative scope: every archive remains a self-contained snapshot of the
 * current vault. The diff is recorded for reporting and as the next baseline;
 * it is not used to omit unchanged files from the archive, and cross-archive
 * chain replay is not implemented here.
 */

export interface FileFingerprint {
  mtime: number;
  size: number;
}

export interface FileSnapshot extends FileFingerprint {
  path: string;
}

export interface BackupManifest {
  version: 1;
  baselineAt: number;
  previous: string | null;
  files: Record<string, FileFingerprint>;
}

export interface BackupDiff {
  added: string[];
  modified: string[];
  removed: string[];
  unchanged: string[];
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.mtime === b.mtime && a.size === b.size;
}

/**
 * Diff the current vault snapshot against the previous baseline and build the
 * new manifest. `previousArchive` is the last archive name (chain link), or
 * null on the first backup.
 */
export function buildManifest(
  current: FileSnapshot[],
  prev: BackupManifest | null,
  now: number,
  previousArchive: string | null,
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
    };
  } catch {
    return null;
  }
}
