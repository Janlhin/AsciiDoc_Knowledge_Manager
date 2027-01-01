/**
 * Issue #401 — selective point-in-time restore with a conflict preview.
 *
 * Restore used to be all-or-nothing: every archive entry was written, and an
 * existing target file was silently skipped. This module adds the planning
 * half of a selective restore:
 *
 *  - `classifyRestoreEntries` labels every archive entry `new` / `conflict` /
 *    `same` against the chosen target directory, one entry at a time, keeping
 *    the streaming-restore memory property (one entry in flight);
 *  - `diffText` renders a line diff (target content → archive content) for a
 *    textual conflict;
 *  - `restoreSelectedEntries` writes only the entries the user ticked, and
 *    replaces an existing file only when the user explicitly approved it.
 *
 * "Same" is deliberately conservative. The backup manifest records only
 * mtime + size — there is no content hash to trust — so a file is called
 * identical only when its bytes were actually compared and matched. Anything
 * that could not be compared (oversized target, unreadable archive entry, an
 * existing directory in the way) stays a `conflict`. Binary entries never get
 * a text diff; they only get an overwrite decision.
 */
import { isEditableTextPath } from "../attachments";
import type { RestoreArchive, RestoreIO, RestoreSummary } from "./backup";

/** Targets above this size are never byte-compared (they stay `conflict`). */
export const RESTORE_COMPARE_MAX_BYTES = 2 * 1024 * 1024;

export type RestoreEntryStatus = "new" | "conflict" | "same";

export interface RestoreEntry {
  /** Archive-relative path, exactly as `RestoreArchive.relPaths` carries it. */
  path: string;
  status: RestoreEntryStatus;
  /** true ⟺ the path is a binary attachment; it is never text-diffed. */
  binary: boolean;
}

/** What the restore target currently holds for one archive entry. */
export interface RestoreExisting {
  exists: boolean;
  size: number;
  /** Target bytes when they could be read for comparison; null otherwise. */
  bytes: Uint8Array | null;
}

/** Target-side reads the planner needs; implemented by `tauriRestoreIO()`. */
export interface RestoreInspectIO {
  readExisting: (session: string, relPath: string, maxBytes: number) => Promise<RestoreExisting>;
}

/** Which entries the user chose to write; conflicts only via `overwrite`. */
export interface RestoreSelection {
  /** Archive-relative paths to write as new files (create-only). */
  paths: readonly string[];
  /** Conflicting archive-relative paths the user approved to overwrite. */
  overwrite: readonly string[];
}

export interface ClassifyOptions {
  /** Compare ceiling, default `RESTORE_COMPARE_MAX_BYTES`. */
  maxCompareBytes?: number;
  onProgress?: (done: number, total: number) => void;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Label every archive entry against the target. Sequential on purpose: at most
 * one decompressed entry and one target file are held at a time, and a new
 * entry is never decompressed just to prove it does not exist yet.
 */
export async function classifyRestoreEntries(
  archive: RestoreArchive,
  session: string,
  inspect: RestoreInspectIO,
  opts: ClassifyOptions = {},
): Promise<RestoreEntry[]> {
  const maxBytes = opts.maxCompareBytes ?? RESTORE_COMPARE_MAX_BYTES;
  const total = archive.relPaths.length;
  const entries: RestoreEntry[] = [];
  for (let i = 0; i < total; i++) {
    const path = archive.relPaths[i]!;
    const binary = !isEditableTextPath(path);
    const existing = await inspect.readExisting(session, path, maxBytes);
    let status: RestoreEntryStatus;
    if (!existing.exists) {
      status = "new";
    } else if (existing.bytes === null) {
      // Could not read the target for comparison (too large / not a file /
      // unreadable): never claim "same" without comparing the bytes.
      status = "conflict";
    } else {
      let archived: Uint8Array | null;
      try {
        archived = await archive.readEntry(path);
      } catch {
        archived = null; // corrupt entry: still a conflict, never "same"
      }
      status = archived !== null && bytesEqual(existing.bytes, archived) ? "same" : "conflict";
    }
    entries.push({ path, status, binary });
    opts.onProgress?.(i + 1, total);
  }
  return entries;
}

/* --------------------------------- diff ---------------------------------- */

export type DiffLineKind = "context" | "added" | "removed";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** LCS table cells above this are skipped in favour of a lossless block diff. */
const DIFF_MAX_CELLS = 1_000_000;

/** Lines of a text file; CRLF / lone CR fold to LF and one trailing newline is
 *  a terminator, not an extra empty line, so line endings never show as edits. */
function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function middleDiff(a: string[], b: string[]): DiffLine[] {
  const m = a.length;
  const n = b.length;
  if (m === 0) return b.map((text) => ({ kind: "added" as const, text }));
  if (n === 0) return a.map((text) => ({ kind: "removed" as const, text }));
  if ((m + 1) * (n + 1) > DIFF_MAX_CELLS) {
    // Too large for a minimal diff: report the whole middle as removed then
    // added. Every line is still shown (lossless), just not paired up.
    return [
      ...a.map((text) => ({ kind: "removed" as const, text })),
      ...b.map((text) => ({ kind: "added" as const, text })),
    ];
  }
  const w = n + 1;
  const lcs = new Int32Array((m + 1) * w);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      lcs[i * w + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * w + j + 1]! + 1
          : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "context", text: a[i]! });
      i++;
      j++;
    } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
      // Removals first, then additions: a changed line reads old → new.
      out.push({ kind: "removed", text: a[i]! });
      i++;
    } else {
      out.push({ kind: "added", text: b[j]! });
      j++;
    }
  }
  while (i < m) out.push({ kind: "removed", text: a[i++]! });
  while (j < n) out.push({ kind: "added", text: b[j++]! });
  return out;
}

/**
 * Line diff of `before` → `after`. Common prefix/suffix lines stay context;
 * only the differing middle goes through the LCS table.
 */
export function diffText(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const out: DiffLine[] = [];
  for (let k = 0; k < head; k++) out.push({ kind: "context", text: a[k]! });
  out.push(...middleDiff(a.slice(head, a.length - tail), b.slice(head, b.length - tail)));
  for (let k = a.length - tail; k < a.length; k++) out.push({ kind: "context", text: a[k]! });
  return out;
}

/* ------------------------------- execution ------------------------------- */

/**
 * Write the selected entries one at a time, in archive order. `overwrite` is
 * passed through to the backend only for explicitly approved conflicts; every
 * other selected entry stays create-only. Unknown paths are ignored, so a
 * stale selection can never write something that is not in the archive.
 */
export async function restoreSelectedEntries(
  session: string,
  archive: RestoreArchive,
  io: RestoreIO,
  selection: RestoreSelection,
): Promise<RestoreSummary> {
  const overwrite = new Set(selection.overwrite);
  const plain = new Set(selection.paths);
  for (const rel of archive.relPaths) {
    let overwriteEntry: boolean;
    if (overwrite.has(rel)) overwriteEntry = true;
    else if (plain.has(rel)) overwriteEntry = false;
    else continue;
    const bytes = await archive.readEntry(rel);
    await io.writeRestoredFile(session, rel, bytes, overwriteEntry);
  }
  return io.finish(session);
}
