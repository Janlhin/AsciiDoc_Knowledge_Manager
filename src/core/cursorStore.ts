/**
 * Per-file reading breakpoint store (issue #396).
 *
 * Mirrors `core/foldStore.ts`: pure-TS state module backed by localStorage
 * (`geode.cursor.<path>`), NOT by vault `.md` / `.obsidian` files — zero new
 * vault write path. All localStorage access is wrapped in try/catch so private
 * mode / quota errors degrade silently to session-only state.
 *
 * Position is stored as `{ line, column, scrollTop }` (0-based line + 0-based
 * UTF-16 offset within that line, plus pixel scrollTop), NOT a bare document
 * offset: inserting/removing text above the caret leaves the line number intact
 * instead of drifting the caret by the edited byte count. On restore, line and
 * column are clamped against the current document, so a shortened file never
 * throws or jumps past EOF.
 */
import type { EditorState } from "@codemirror/state";

/** Per-file reading breakpoint. `line` / `column` are 0-based. */
export interface CursorInfo {
  line: number;
  column: number;
  scrollTop: number;
}

export const CURSOR_KEY_PREFIX = "geode.cursor.";
/** Bound localStorage growth for long-lived vaults with many deleted notes. */
export const MAX_CURSOR_ENTRIES = 500;

export function cursorKeyFor(path: string): string {
  return CURSOR_KEY_PREFIX + path;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isValidInfo(v: unknown): v is CursorInfo {
  return (
    typeof v === "object" &&
    v !== null &&
    isNonNegativeInt((v as CursorInfo).line) &&
    isNonNegativeInt((v as CursorInfo).column) &&
    typeof (v as CursorInfo).scrollTop === "number" &&
    Number.isFinite((v as CursorInfo).scrollTop) &&
    (v as CursorInfo).scrollTop >= 0
  );
}

/** Read `geode.cursor.<path>`; null on missing / parse failure / malformed shape. */
export function loadCursorInfo(path: string): CursorInfo | null {
  try {
    const raw = localStorage.getItem(cursorKeyFor(path));
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidInfo(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Snapshot all `geode.cursor.*` keys currently in localStorage. */
function cursorKeys(): string[] {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key !== null && key.startsWith(CURSOR_KEY_PREFIX)) out.push(key);
  }
  return out;
}

/** Remove oldest entries (localStorage insertion order) until within the cap. */
function enforceCap(keepKey: string | null): void {
  const keys = cursorKeys();
  let excess = keys.length - MAX_CURSOR_ENTRIES;
  for (const key of keys) {
    if (excess <= 0) break;
    if (key === keepKey) continue;
    localStorage.removeItem(key);
    excess--;
  }
}

/** Persist one breakpoint. null / origin → removeItem (no empty key left). */
export function saveCursorInfo(path: string, info: CursorInfo | null): void {
  try {
    const key = cursorKeyFor(path);
    if (
      info === null ||
      (info.line === 0 && info.column === 0 && info.scrollTop === 0)
    ) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, JSON.stringify(info));
    enforceCap(key);
  } catch {
    /* private mode / quota — degrade to session-only (no persistence) */
  }
}

/** Snapshot the editor's main cursor as line + inline offset + scrollTop. */
export function cursorInfoFromState(state: EditorState, scrollTop: number): CursorInfo {
  const pos = Math.min(Math.max(0, state.selection.main.head), state.doc.length);
  const line = state.doc.lineAt(pos);
  return {
    line: line.number - 1,
    column: pos - line.from,
    scrollTop: Number.isFinite(scrollTop) ? Math.max(0, Math.round(scrollTop)) : 0,
  };
}

/**
 * Project a saved breakpoint onto the current document, clamping line and
 * inline offset so a shortened / edited file never throws or lands past EOF.
 */
export function resolveCursorInfo(
  state: EditorState,
  info: CursorInfo,
): { pos: number; scrollTop: number } {
  const lineNo = Number.isFinite(info.line) ? Math.floor(info.line) : 0;
  const clampedLine = Math.min(Math.max(0, lineNo), state.doc.lines - 1);
  const line = state.doc.line(clampedLine + 1);
  const column = Number.isFinite(info.column) ? Math.floor(info.column) : 0;
  const clampedCol = Math.min(Math.max(0, column), line.to - line.from);
  const scrollTop = Number.isFinite(info.scrollTop) ? Math.max(0, info.scrollTop) : 0;
  return { pos: line.from + clampedCol, scrollTop };
}

/**
 * Remove breakpoints for paths absent from the current vault and enforce the
 * entry cap. Called on vault switch; returns the number of removed keys.
 */
export function pruneCursorInfos(validPaths: ReadonlySet<string>): number {
  try {
    let removed = 0;
    for (const key of cursorKeys()) {
      const path = key.slice(CURSOR_KEY_PREFIX.length);
      if (!validPaths.has(path)) {
        localStorage.removeItem(key);
        removed++;
      }
    }
    enforceCap(null);
    return removed;
  } catch {
    return 0;
  }
}
