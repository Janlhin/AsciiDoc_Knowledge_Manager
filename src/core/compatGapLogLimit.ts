import { Store } from "./store";

/**
 * Issue #480: capacity of the Obsidian-compat gap ring buffer shown in
 * Settings → Plugin management → Compatibility diagnostics.
 *
 * Persisted under `adkm.compat.gapLogLimit`; default 200. Values are clamped to
 * a sane positive range and non-numeric input falls back to the default.
 */
export const COMPAT_GAP_LOG_LIMIT_KEY = "adkm.compat.gapLogLimit";
export const DEFAULT_COMPAT_GAP_LOG_LIMIT = 200;
export const MIN_COMPAT_GAP_LOG_LIMIT = 1;
export const MAX_COMPAT_GAP_LOG_LIMIT = 10_000;

/** Coerce any stored/entered value into an integer within [MIN, MAX]. */
export function normalizeCompatGapLogLimit(value: unknown): number {
  if (value === null || value === undefined) return DEFAULT_COMPAT_GAP_LOG_LIMIT;
  if (typeof value === "string" && value.trim() === "") return DEFAULT_COMPAT_GAP_LOG_LIMIT;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_COMPAT_GAP_LOG_LIMIT;
  const floor = Math.floor(parsed);
  return Math.min(MAX_COMPAT_GAP_LOG_LIMIT, Math.max(MIN_COMPAT_GAP_LOG_LIMIT, floor));
}

function readLimit(): number {
  try {
    const raw = localStorage.getItem(COMPAT_GAP_LOG_LIMIT_KEY);
    return raw === null ? DEFAULT_COMPAT_GAP_LOG_LIMIT : normalizeCompatGapLogLimit(raw);
  } catch {
    return DEFAULT_COMPAT_GAP_LOG_LIMIT;
  }
}

/** Current gap ring capacity. */
export const compatGapLogLimit = new Store<number>(readLimit());

/** Persist and publish a new capacity; returns the normalized value applied. */
export function setCompatGapLogLimit(value: number): number {
  const next = normalizeCompatGapLogLimit(value);
  compatGapLogLimit.set(next);
  try {
    localStorage.setItem(COMPAT_GAP_LOG_LIMIT_KEY, String(next));
  } catch {
    /* storage unavailable — limit stays session-local */
  }
  return next;
}
