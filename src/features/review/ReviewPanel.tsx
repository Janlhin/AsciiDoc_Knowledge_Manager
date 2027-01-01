/**
 * Issue #470 — left-sidebar review queue panel.
 *
 * Lists notes whose review due field is today or earlier (from the live
 * metadata index) and lets the user rate the current note with the three
 * buttons Again / Tomorrow / One week, which write the due field and
 * `review_interval` back into the note's document header / YAML frontmatter.
 * No private store: everything shown comes from `NoteMetadata`, so the same
 * data is visible to Obsidian opening the vault.
 */
import { useMemo, useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { useI18n, type I18nKey } from "@core/i18n";
import { useStore } from "@core/store";
import { basename, stripExtension } from "@core/vault";
import {
  applyReviewRating,
  listDueReviews,
  reviewSettings,
  type ReviewRating,
} from "@core/review";
import "./review.scss";

const RATINGS: ReadonlyArray<{ rating: ReviewRating; labelKey: I18nKey }> = [
  { rating: "again", labelKey: "review.again" },
  { rating: "tomorrow", labelKey: "review.tomorrow" },
  { rating: "week", labelKey: "review.week" },
];

function noteLabel(path: string): string {
  return stripExtension(basename(path));
}

export function ReviewPanel() {
  const app = useApp();
  const t = useI18n();
  const settings = useStore(reviewSettings);
  const metaRevision = useStore(app.metadata.revision);
  useStore(app.workspace.state);
  const [selected, setSelected] = useState<string | null>(null);
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const due = useMemo(
    () =>
      listDueReviews(app.metadata.getAll(), {
        dueField: settings.dueField,
        maxPerDay: settings.maxPerDay,
      }),
    // metaRevision is the index-change signal; getAll() itself is not reactive
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [app.metadata, settings.dueField, settings.maxPerDay, metaRevision],
  );

  const activeFile = app.workspace.getActiveFile();
  const current =
    (selected !== null && due.some((item) => item.path === selected) ? selected : null) ??
    (activeFile !== null && due.some((item) => item.path === activeFile) ? activeFile : null) ??
    (due[0]?.path ?? null);

  const openNote = (path: string): void => {
    setSelected(path);
    app.workspace.openFile(path);
  };

  const rate = async (path: string, rating: ReviewRating): Promise<void> => {
    if (pendingPath !== null) return;
    setPendingPath(path);
    setFailed(false);
    try {
      const outcome = await applyReviewRating(
        { vault: app.vault, documents: app.documents, metadata: app.metadata },
        path,
        rating,
        { dueField: settings.dueField },
      );
      if (!outcome.ok) setFailed(true);
    } catch (err) {
      console.error(`[review] failed to rate ${path}`, err);
      setFailed(true);
    } finally {
      setPendingPath(null);
    }
  };

  return (
    <div className="review-panel" data-testid="review-panel">
      <div className="panel-header">
        <span className="review-title">{t("review.title")}</span>
        <span className="review-count" data-testid="review-due-count">
          {t("review.dueCount", { count: due.length })}
        </span>
      </div>

      {due.length === 0 ? (
        <div className="review-empty" data-testid="review-empty">
          <p>{t("review.empty")}</p>
          <p className="review-empty-hint">{t("review.emptyHint")}</p>
        </div>
      ) : (
        <ul className="review-list" data-testid="review-list">
          {due.map((item) => {
            const isCurrent = item.path === current;
            return (
              <li
                key={item.path}
                className={`review-item${isCurrent ? " is-current" : ""}`}
                data-testid="review-item"
                data-review-path={item.path}
              >
                <button
                  type="button"
                  className="review-item-open"
                  data-testid="review-item-open"
                  title={item.path}
                  onClick={() => openNote(item.path)}
                >
                  <Icon name="file-text" size={14} />
                  <span className="review-item-name">{noteLabel(item.path)}</span>
                  <span className="review-item-due">
                    {t("review.dueLabel", { date: item.due })}
                  </span>
                </button>
                {isCurrent && (
                  <div
                    className="review-actions"
                    role="group"
                    aria-label={t("review.actionsAria")}
                  >
                    {RATINGS.map(({ rating, labelKey }) => (
                      <button
                        key={rating}
                        type="button"
                        className={`review-rate-btn review-rate-${rating}`}
                        data-testid={`review-rate-${rating}`}
                        disabled={pendingPath !== null}
                        onClick={() => void rate(item.path, rating)}
                      >
                        {t(labelKey)}
                      </button>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {failed && (
        <div className="review-error" role="alert" data-testid="review-error">
          {t("review.writeFailed")}
        </div>
      )}
    </div>
  );
}
