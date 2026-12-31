/**
 * Issue #402 — backup archive name contract, shared by the archive writer
 * (`backup.ts`), the chain rules (`backupChain.ts`) and their callers.
 *
 * Kept as a leaf module (no imports) so chain logic can use the naming rules
 * without importing the orchestration module. Every name the app may prune or
 * list is bounded by this contract; an incremental archive is a normal archive
 * whose stem ends in `-inc`.
 */

export const BACKUP_PREFIX = "adkm-backup-";
export const BACKUP_SUFFIX = ".zip";
/** Encrypted envelope suffix; these envelopes are encrypted archives to prune. */
export const ENCRYPTED_SUFFIX = ".adkmenc";
export const SIDECAR_SUFFIX = ".manifest.json";

/** Suffix placed on the stem (before the archive extension) of an incremental archive. */
export const INCREMENTAL_MARKER = "-inc";

/** `adkm-backup-20261116-121930.zip` — sortable, and the only name we may prune. */
export function backupFileName(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${BACKUP_PREFIX}${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${BACKUP_SUFFIX}`;
}

/** An app-owned archive (plain ZIP or encrypted envelope), never a sidecar. */
export function isBackupFileName(name: string): boolean {
  return name.startsWith(BACKUP_PREFIX) &&
    (name.endsWith(BACKUP_SUFFIX) || name.endsWith(ENCRYPTED_SUFFIX));
}

export function isBackupSidecarName(name: string): boolean {
  return name.startsWith(BACKUP_PREFIX) && name.endsWith(SIDECAR_SUFFIX);
}

/**
 * True when the archive is an incremental link in a chain (stem ends in
 * `-inc`). A plain archive name is a self-contained full baseline.
 */
export function isIncrementalBackupName(name: string): boolean {
  if (!isBackupFileName(name)) return false;
  const stem = name.replace(/\.(zip|adkmenc)$/, "");
  return stem.endsWith(INCREMENTAL_MARKER);
}

/**
 * Manifest sidecar sitting next to the archive: strip the archive suffix (`.zip`
 * or `.adkmenc`) and append `.manifest.json`. The archive itself gains no member,
 * so the existing on-disk ZIP format is untouched.
 */
export function manifestSidecarName(archiveName: string): string {
  const base = archiveName.replace(/\.(zip|adkmenc)$/, "");
  return `${base}${SIDECAR_SUFFIX}`;
}
