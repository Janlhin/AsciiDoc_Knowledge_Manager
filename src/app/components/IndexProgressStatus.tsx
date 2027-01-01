/**
 * Issue #404 — status-bar indicator for the search-index backfill:
 * "索引 420/647" plus a cancel button wired to `cancelSearchIndex()`.
 *
 * Subscribes to the throttled `indexProgress` store on its own so progress
 * snapshots re-render only this leaf, never the whole app tree. Hidden while
 * idle, when the `geode.indexProgressInStatusBar` setting is off, or when the
 * status bar itself is hidden (the footer isn't rendered).
 */
import { Store, useStore } from "@core/store";
import { useI18n } from "@core/i18n";
import { indexProgressInStatusBar } from "@core/appearance";
import * as indexer from "@core/indexer";
import type { IndexProgressState } from "@core/indexer";

/** Idle stand-in when the indexer module is partially stubbed (e.g. test harnesses
 *  that only provide `startSearchIndex`); real runtime always has the live store. */
const IDLE_PROGRESS: IndexProgressState = { active: false, processed: 0, total: 0, written: 0 };
const FALLBACK_PROGRESS = new Store<IndexProgressState>({ ...IDLE_PROGRESS });

function indexProgressStore(): Store<IndexProgressState> {
  try {
    return indexer.indexProgress ?? FALLBACK_PROGRESS;
  } catch {
    return FALLBACK_PROGRESS;
  }
}

function cancelIndexing(): void {
  try {
    indexer.cancelSearchIndex?.();
  } catch {
    // optional in partial harnesses
  }
}

export function IndexProgressStatus() {
  const t = useI18n();
  const enabled = useStore(indexProgressInStatusBar);
  const progress = useStore(indexProgressStore());
  if (!enabled || !progress.active || progress.total <= 0) return null;
  return (
    <span className="status-item status-index-progress" data-testid="status-index-progress">
      <span className="status-index-progress-label">
        {t("status.indexProgress", { done: progress.processed, total: progress.total })}
      </span>
      <button
        type="button"
        className="status-index-progress-cancel"
        data-testid="index-progress-cancel"
        title={t("status.cancelIndexing")}
        aria-label={t("status.cancelIndexing")}
        onClick={() => cancelIndexing()}
      >
        ×
      </button>
    </span>
  );
}
