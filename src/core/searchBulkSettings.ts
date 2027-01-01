/**
 * Issue #472 — `adkm.search.confirmBatchSize` setting.
 *
 * Search-result bulk operations always ask for one confirmation. When the
 * selected file count EXCEEDS this threshold, a second, explicit confirmation
 * is required before anything is written (guard against accidental 50-file
 * rewrites). Default 10. Persistence reuses the existing localStorage-backed
 * Store pattern (same channel as the appearance / audit settings).
 */
import { Store } from "./store";

/** Exact key requested by issue #472. */
export const SEARCH_CONFIRM_BATCH_SIZE_KEY = "adkm.search.confirmBatchSize";
export const DEFAULT_SEARCH_CONFIRM_BATCH_SIZE = 10;

/** Coerce a stored / user-supplied value to a non-negative integer; any
 *  unparsable / negative / non-finite value falls back to the default 10. */
export function coerceConfirmBatchSize(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SEARCH_CONFIRM_BATCH_SIZE;
  return Math.floor(n);
}

function readStored(): number {
  try {
    const raw = localStorage.getItem(SEARCH_CONFIRM_BATCH_SIZE_KEY);
    return raw === null ? DEFAULT_SEARCH_CONFIRM_BATCH_SIZE : coerceConfirmBatchSize(raw);
  } catch {
    return DEFAULT_SEARCH_CONFIRM_BATCH_SIZE;
  }
}

/** Observable current threshold (reactive: settings UI + search panel read it). */
export const searchConfirmBatchSize = new Store<number>(readStored());

/** Current threshold as a plain number. */
export function getSearchConfirmBatchSize(): number {
  return searchConfirmBatchSize.get();
}

/** Persist a new threshold, returning the coerced value actually stored. */
export function setSearchConfirmBatchSize(value: number): number {
  const next = coerceConfirmBatchSize(value);
  searchConfirmBatchSize.set(next);
  try {
    localStorage.setItem(SEARCH_CONFIRM_BATCH_SIZE_KEY, String(next));
  } catch {
    /* storage unavailable — session-only */
  }
  return next;
}

/** True when `count` exceeds the threshold and thus needs the SECOND confirm. */
export function needsBatchConfirm(count: number, limit: number = getSearchConfirmBatchSize()): boolean {
  return count > limit;
}
