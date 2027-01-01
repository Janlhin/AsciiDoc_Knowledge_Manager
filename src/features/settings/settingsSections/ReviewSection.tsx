/**
 * Issue #470 — review settings section (`adkm.review.dueField` /
 * `adkm.review.maxPerDay`). Inputs commit on blur / Enter so a partially typed
 * field name never gets sanitized mid-keystroke.
 */
import { useEffect, useState } from "react";
import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";
import {
  reviewSettings,
  sanitizeDueField,
  setReviewDueField,
  setReviewMaxPerDay,
} from "@core/review";

export function ReviewSection() {
  const t = useI18n();
  const settings = useStore(reviewSettings);
  const [dueDraft, setDueDraft] = useState(settings.dueField);
  const [maxDraft, setMaxDraft] = useState(String(settings.maxPerDay));

  useEffect(() => {
    setDueDraft(settings.dueField);
  }, [settings.dueField]);
  useEffect(() => {
    setMaxDraft(String(settings.maxPerDay));
  }, [settings.maxPerDay]);

  const commitDueField = (): void => {
    const next = sanitizeDueField(dueDraft);
    setReviewDueField(next);
    setDueDraft(next);
  };

  const commitMaxPerDay = (): void => {
    const raw = maxDraft.trim();
    if (/^\d+$/.test(raw)) setReviewMaxPerDay(Number(raw));
    // reflect the clamped / persisted value (invalid drafts fall back to it)
    setMaxDraft(String(reviewSettings.get().maxPerDay));
  };

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.review")}</h2>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.reviewDueField")}</div>
          <div className="setting-desc">{t("settings.reviewDueFieldDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="text"
          value={dueDraft}
          placeholder="review_due"
          spellCheck={false}
          aria-label={t("settings.reviewDueField")}
          data-testid="settings-review-due-field"
          onChange={(e) => setDueDraft(e.target.value)}
          onBlur={commitDueField}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.reviewMaxPerDay")}</div>
          <div className="setting-desc">{t("settings.reviewMaxPerDayDesc")}</div>
        </div>
        <input
          className="settings-text-input"
          type="number"
          min={1}
          max={999}
          step={1}
          value={maxDraft}
          aria-label={t("settings.reviewMaxPerDay")}
          data-testid="settings-review-max-per-day"
          onChange={(e) => setMaxDraft(e.target.value)}
          onBlur={commitMaxPerDay}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
        />
      </div>
    </section>
  );
}
