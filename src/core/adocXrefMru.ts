/**
 * Per-vault MRU of recently opened AsciiDoc xref targets (issue #380), backing
 * the "rank by recent opens / reference frequency" option of xref completion.
 *
 * Mirrors `core/commandMru.ts`: stored in raw localStorage, best-effort (any
 * storage failure degrades to no recency), bounded, deduplicated. Core holds no
 * `app`, so callers pass `app.vault.vaultName`.
 */
const MAX_RECENT = 100;
const recentKey = (vaultName: string) => `geode.xrefRecent:${vaultName}`;

/** The recent xref target paths, most-recent first ([] on missing / corrupt / no storage). */
export function loadRecentXrefPaths(vaultName: string): string[] {
  try {
    const raw = localStorage.getItem(recentKey(vaultName));
    if (!raw) return [];
    const arr: unknown = JSON.parse(raw);
    return Array.isArray(arr)
      ? [...new Set(arr.filter((x): x is string => typeof x === "string" && x.length > 0))]
      : [];
  } catch {
    return [];
  }
}

/** Record `path` as the most-recent xref target (dedupe → unshift → cap). No-op on failure. */
export function recordRecentXrefPath(vaultName: string, path: string): void {
  if (!path) return;
  try {
    const next = [path, ...loadRecentXrefPaths(vaultName).filter((x) => x !== path)].slice(
      0,
      MAX_RECENT,
    );
    localStorage.setItem(recentKey(vaultName), JSON.stringify(next));
  } catch {
    /* localStorage quota/corrupt/unavailable — recency is best-effort */
  }
}
