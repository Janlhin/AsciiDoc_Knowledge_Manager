/**
 * Issue #472 — search-result multi-select helpers (mirrors Explorer R138:
 * plain click toggles, Shift-click selects the inclusive range from the last
 * anchor). Pure — exported for unit tests and the SearchPanel.
 */

/** Toggle `path` in/out of a copy of `selected` (never mutates the input). */
export function toggleSelection(selected: ReadonlySet<string>, path: string): Set<string> {
  const next = new Set(selected);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  return next;
}

/**
 * Select the inclusive contiguous range `anchor → path` in render order.
 * The anchor stays fixed across successive Shift-clicks (Obsidian/Explorer
 * parity). Missing / no-longer-visible anchors fall back to selecting only
 * the clicked path.
 */
export function rangeSelection(
  visible: readonly string[],
  anchor: string | null,
  path: string,
): Set<string> {
  const clickIdx = visible.indexOf(path);
  if (clickIdx === -1) return new Set();
  const anchorIdx = anchor === null ? -1 : visible.indexOf(anchor);
  if (anchorIdx === -1) return new Set([path]);
  const [lo, hi] = anchorIdx <= clickIdx ? [anchorIdx, clickIdx] : [clickIdx, anchorIdx];
  return new Set(visible.slice(lo, hi + 1));
}
