/**
 * T-058 / D-027 — startup behavior: replay the previous session's tabs, or open
 * a fresh window.
 *
 * Before this setting the app always replayed: `Workspace` persisted its pane
 * tree and tabs per vault in localStorage (T-035) and restored them in the
 * constructor. Browsers expose the same choice as "继续浏览上次打开的网页 /
 * 打开新标签页"; this module puts it behind a real setting.
 *
 * Semantics of "fresh" (deliberately asymmetric, see D-027):
 *   - boot: the persisted layout is IGNORED — no tabs come back;
 *   - the persisted snapshot is NOT overwritten either, so switching back to
 *     "restore" still brings back the last restored session rather than an
 *     empty one;
 *   - consequence (documented in the settings copy): tab changes made while in
 *     "fresh" mode are not remembered.
 */
import { Store } from "./store";

export type StartupMode = "restore" | "fresh";

const STORAGE_KEY = "adkm.startupMode";

/** Tolerant parse: anything unrecognised (or a corrupt/absent value) means the
 *  historical behaviour, "restore". */
export function normalizeStartupMode(raw: unknown): StartupMode {
  return raw === "fresh" ? "fresh" : "restore";
}

function readInitial(): StartupMode {
  try {
    return normalizeStartupMode(localStorage.getItem(STORAGE_KEY));
  } catch {
    return "restore";
  }
}

export const startupMode = new Store<StartupMode>(readInitial());

export function setStartupMode(mode: StartupMode): void {
  startupMode.set(mode);
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* storage unavailable — the choice still applies to this session */
  }
}

/** Boot gate consulted by `Workspace.restore()`. */
export function shouldRestoreSession(): boolean {
  return startupMode.get() === "restore";
}

/** Whether a state change may overwrite the persisted layout. */
export function shouldPersistSession(): boolean {
  return startupMode.get() === "restore";
}

/** Issue #405 (settings batch 2): warn before opening a huge text note, offering
 *  read-only preview or continue editing (KB threshold, default 1024 = 1 MB).
 *  <= 0 is clamped to 1; unreadable values fall back to 1024. The warning gate
 *  itself is tracked by the large-note protection feature issue. */
const LARGE_NOTE_WARN_KEY = "geode.largeNoteEditorWarnKb";
export const LARGE_NOTE_EDITOR_WARN_KB_DEFAULT = 1024;

export function normalizeLargeNoteEditorWarnKb(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return LARGE_NOTE_EDITOR_WARN_KB_DEFAULT;
  return Math.max(1, Math.round(n));
}

function readLargeNoteEditorWarnKb(): number {
  try {
    const raw = localStorage.getItem(LARGE_NOTE_WARN_KEY);
    return raw === null ? LARGE_NOTE_EDITOR_WARN_KB_DEFAULT : normalizeLargeNoteEditorWarnKb(raw);
  } catch {
    return LARGE_NOTE_EDITOR_WARN_KB_DEFAULT;
  }
}

export const largeNoteEditorWarnKb = new Store<number>(readLargeNoteEditorWarnKb());

export function setLargeNoteEditorWarnKb(kb: number): void {
  const next = normalizeLargeNoteEditorWarnKb(kb);
  largeNoteEditorWarnKb.set(next);
  try {
    localStorage.setItem(LARGE_NOTE_WARN_KEY, String(next));
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Issue #405: show search-index backfill progress and cancel in the status bar.
 *  Default ON = the intended observability behaviour once the feature issue wires
 *  it; the store is the setting skeleton. */
const INDEX_PROGRESS_KEY = "geode.indexProgressInStatusBar";

function readStartupFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

export const indexProgressInStatusBar = new Store<boolean>(
  readStartupFlag(INDEX_PROGRESS_KEY, true),
);

export function setIndexProgressInStatusBar(on: boolean): void {
  indexProgressInStatusBar.set(on);
  try {
    localStorage.setItem(INDEX_PROGRESS_KEY, String(on));
  } catch {
    /* storage unavailable — session-only */
  }
}
