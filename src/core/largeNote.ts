/**
 * Issue #404 — large-note editing guard.
 *
 * The search index already caps indexed bodies at 400k chars, but nothing
 * stopped a tens-of-MB collected `.adoc` from being mounted straight into
 * CodeMirror. This module owns the machine-local threshold setting
 * (`geode.largeNoteEditorWarnKb`, default 1024 KB), the pure "should this open
 * be gated?" predicate and the per-session approval memory.
 *
 * Scope: editable text notes only. Attachment previews (PDF/EPUB/Office/…)
 * are already governed by `heavyLoadMode` (Q-007 / D-034) and must never be
 * intercepted by this threshold.
 */
import { isEditableTextPath } from "./attachments";
import { Store } from "./store";

const WARN_KB_KEY = "geode.largeNoteEditorWarnKb";

/** Default threshold in KB: notes above 1 MB ask before opening in the editor. */
export const LARGE_NOTE_WARN_KB_DEFAULT = 1024;
export const LARGE_NOTE_WARN_KB_MIN = 64;
export const LARGE_NOTE_WARN_KB_MAX = 102400; // 100 MB

/** Clamp a threshold (KB) to a sane integer; junk falls back to the default. */
export function clampLargeNoteWarnKb(n: number): number {
  if (!Number.isFinite(n)) return LARGE_NOTE_WARN_KB_DEFAULT;
  return Math.min(LARGE_NOTE_WARN_KB_MAX, Math.max(LARGE_NOTE_WARN_KB_MIN, Math.round(n)));
}

function readWarnKb(): number {
  try {
    const raw = localStorage.getItem(WARN_KB_KEY);
    return raw === null ? LARGE_NOTE_WARN_KB_DEFAULT : clampLargeNoteWarnKb(Number(raw));
  } catch {
    return LARGE_NOTE_WARN_KB_DEFAULT;
  }
}

/** Large-note warning threshold in KB (default 1024). Consumed reactively by
 *  LargeNoteGuard; takes effect immediately when changed. */
export const largeNoteEditorWarnKb = new Store<number>(readWarnKb());

export function setLargeNoteEditorWarnKb(kb: number): void {
  const clamped = clampLargeNoteWarnKb(kb);
  largeNoteEditorWarnKb.set(clamped);
  try {
    localStorage.setItem(WARN_KB_KEY, String(clamped));
  } catch {
    /* storage unavailable — session-only */
  }
}

/**
 * True ⟺ opening `path` (known byte size `sizeBytes`) should hit the
 * large-note guard: it must be an editable text note and *strictly* larger
 * than the threshold. Attachments and unknown sizes are never gated.
 */
export function isLargeTextNote(
  path: string | null | undefined,
  sizeBytes: number | null | undefined,
  warnKb: number,
): boolean {
  if (typeof path !== "string" || path === "") return false;
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return false;
  if (!isEditableTextPath(path)) return false;
  return sizeBytes > clampLargeNoteWarnKb(warnKb) * 1024;
}

/** Human-readable size for the guard prompt ("30.0 MB" / "850 KB"). */
export function formatNoteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** What the user chose for a large note this session. */
export type LargeNoteChoice = "preview" | "edit";

/**
 * Session-scoped approvals, keyed by vault path. `edit` skips the guard for the
 * rest of the session; `preview` only allows the reading view — switching to
 * live/source re-engages the guard. A fresh session asks again.
 */
const choices = new Map<string, LargeNoteChoice>();

export function getLargeNoteChoice(path: string): LargeNoteChoice | null {
  return choices.get(path) ?? null;
}

export function setLargeNoteChoice(path: string, choice: LargeNoteChoice): void {
  choices.set(path, choice);
}

/** Forget every approval (session reset; used by tests). */
export function resetLargeNoteChoices(): void {
  choices.clear();
}
