/**
 * Issue #474 — 对照预设的「同步滚动」运行时机制。
 *
 * A workspace preset is a static layout object, so the compare preset ("左右双栏 +
 * 同步滚动") needs this separate runtime piece: every mounted EditorPane registers
 * its current scroll container (the CodeMirror scrollDOM in live/source mode, the
 * rendered reading-view scroller in preview mode) here under its tab id. When the
 * compare preset's layout is the applied one (`WorkspaceBase.syncScrollActive`),
 * scrolling one pane proportionally drives the others' scrollTop — the Obsidian
 * "linked panes"-style behaviour the issue asks for.
 *
 * Proportional mapping (not absolute pixels): panes may hold different documents
 * or view modes, and pane widths differ, so scrollTop is mapped by the fraction
 * scrolled within each container's own scrollable span.
 *
 * Re-entrancy: scroll events fire asynchronously after a programmatic scrollTop
 * assignment, so an "echo" map remembers the value we just wrote into another
 * container; a matching echo scroll is swallowed instead of cascading back.
 */

/** The three metrics the proportional mapping needs (subset of HTMLElement). */
export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Map the source's scroll position onto the target's scrollTop, proportionally
 *  within each container's scrollable span, clamped to the target's range. Pure —
 *  exported for the scroll-sync tests. */
export function mapScrollTop(source: ScrollMetrics, target: ScrollMetrics): number {
  const max = Math.max(0, target.scrollHeight - target.clientHeight);
  const srcSpan = source.scrollHeight - source.clientHeight;
  if (srcSpan <= 0) return 0;
  const top = Math.round((source.scrollTop / srcSpan) * max);
  return Math.min(max, Math.max(0, top));
}

interface SyncEntry {
  el: HTMLElement;
  /** session gate — the workspace's `syncScrollActive` flag, read live */
  enabled: () => boolean;
}

const entries = new Map<string, SyncEntry>();
/** elements whose scrollTop we just assigned programmatically → their echo scroll */
const echo = new WeakMap<HTMLElement, number>();

/** Tolerance for the echo match (rounding in mapScrollTop can wiggle by 1px). */
const ECHO_TOLERANCE = 1;

function onScroll(event: Event): void {
  const src = event.target;
  if (!(src instanceof HTMLElement)) return;
  let source: SyncEntry | null = null;
  for (const entry of entries.values()) {
    if (entry.el === src) {
      source = entry;
      break;
    }
  }
  if (!source || !source.enabled()) return;
  const expected = echo.get(src);
  echo.delete(src);
  if (expected !== undefined && Math.abs(src.scrollTop - expected) <= ECHO_TOLERANCE) return;
  for (const entry of entries.values()) {
    if (entry.el === src) continue;
    const top = mapScrollTop(src, entry.el);
    if (Math.abs(entry.el.scrollTop - top) <= ECHO_TOLERANCE) continue;
    echo.set(entry.el, top);
    entry.el.scrollTop = top;
  }
}

/** Register `tabId`'s scroll container. Re-registering the same tab id swaps the
 *  element (mode flips / view rebuilds) without stacking duplicate listeners. */
export function registerSyncScroller(
  tabId: string,
  el: HTMLElement,
  enabled: () => boolean,
): void {
  const prev = entries.get(tabId);
  if (prev) {
    if (prev.el === el) {
      prev.enabled = enabled;
      return;
    }
    prev.el.removeEventListener("scroll", onScroll);
  }
  el.addEventListener("scroll", onScroll, { passive: true });
  entries.set(tabId, { el, enabled });
}

/** Drop `tabId`'s registration (tab closed / sync disabled / pane unmounted). */
export function unregisterSyncScroller(tabId: string): void {
  const prev = entries.get(tabId);
  if (!prev) return;
  prev.el.removeEventListener("scroll", onScroll);
  entries.delete(tabId);
}
