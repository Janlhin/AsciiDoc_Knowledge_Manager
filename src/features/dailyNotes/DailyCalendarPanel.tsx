import { useMemo, useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import {
  dailyNotePathByDate,
  dailyWritingStreak,
  dateKey,
  monthGrid,
  onThisDay,
  openOrCreateDailyNote,
} from "@core/dailyNote";
import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";
import "./dailyCalendar.scss";

/**
 * Issue #399 — sidebar "Daily notes calendar".
 *
 * Uses the 6x7 monthGrid from core/dailyNote, indexes existing daily notes via
 * vault.getFiles(), renders a per-day heat dot + writing streak, opens/creates
 * the clicked day's note, and lists prior-year notes on today's month/day
 * ("on this day"). All dates are local (no UTC day shift).
 */
export function DailyCalendarPanel() {
  const app = useApp();
  const t = useI18n();
  const tree = useStore(app.vault.tree);
  const today = new Date();
  const [view, setView] = useState(() => ({ year: today.getFullYear(), month: today.getMonth() }));

  const byDate = useMemo(
    () => dailyNotePathByDate(app.vault.getFiles()),
    // Re-index whenever the vault tree changes (creation / rename / external edit).
    [tree, app.vault],
  );
  const written = useMemo(() => new Set(byDate.keys()), [byDate]);
  const grid = useMemo(() => monthGrid(view.year, view.month), [view.year, view.month]);
  const streak = dailyWritingStreak(today, written);
  const remember = onThisDay(today, byDate);
  const todayKey = dateKey(today);
  const weekdays = t("calendar.weekdays").split(",");

  const shiftMonth = (delta: number) => {
    const next = new Date(view.year, view.month + delta, 1);
    setView({ year: next.getFullYear(), month: next.getMonth() });
  };

  return (
    <div className="daily-calendar" data-testid="daily-calendar-panel">
      <div className="daily-calendar-header">
        <button
          type="button"
          className="daily-calendar-nav"
          title={t("calendar.monthPrev")}
          aria-label={t("calendar.monthPrev")}
          data-testid="calendar-prev-month"
          onClick={() => shiftMonth(-1)}
        >
          <Icon name="chevron-left" size={14} />
        </button>
        <span className="daily-calendar-title">
          {view.year} / {String(view.month + 1).padStart(2, "0")}
        </span>
        <button
          type="button"
          className="daily-calendar-nav"
          title={t("calendar.monthNext")}
          aria-label={t("calendar.monthNext")}
          data-testid="calendar-next-month"
          onClick={() => shiftMonth(1)}
        >
          <Icon name="chevron-right" size={14} />
        </button>
        <button
          type="button"
          className="daily-calendar-today"
          data-testid="calendar-today"
          onClick={() => setView({ year: today.getFullYear(), month: today.getMonth() })}
        >
          {t("calendar.today")}
        </button>
      </div>

      <div className="daily-calendar-streak" data-testid="calendar-streak">
        {t("calendar.streak", { days: streak })}
      </div>

      <div className="daily-calendar-weekdays">
        {weekdays.map((label, idx) => (
          <span key={idx} className="daily-calendar-weekday">{label}</span>
        ))}
      </div>

      <div className="daily-calendar-grid">
        {grid.flat().map((day) => {
          const key = dateKey(day);
          const inMonth = day.getMonth() === view.month;
          const isWritten = written.has(key);
          return (
            <button
              key={key}
              type="button"
              className={`daily-calendar-day${inMonth ? "" : " is-outside"}${key === todayKey ? " is-today" : ""}${isWritten ? " is-written" : ""}`}
              data-testid={`calendar-day-${key}`}
              data-written={isWritten ? "true" : "false"}
              title={key}
              onClick={() => void openOrCreateDailyNote(app.vault, app.workspace, day)}
            >
              <span className="daily-calendar-day-num">{day.getDate()}</span>
              {isWritten && <span className="daily-calendar-dot" />}
            </button>
          );
        })}
      </div>

      <div className="daily-calendar-on-this-day">
        <div className="daily-calendar-section-title">{t("calendar.onThisDay")}</div>
        {remember.length === 0 ? (
          <div className="daily-calendar-empty">{t("calendar.onThisDayEmpty")}</div>
        ) : (
          remember.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="daily-calendar-remember-item"
              data-testid={`calendar-on-this-day-${dateKey(entry.date)}`}
              onClick={() => app.workspace.openFile(entry.path)}
            >
              <span className="daily-calendar-remember-date">{dateKey(entry.date)}</span>
              <span className="daily-calendar-remember-years">
                {t("calendar.yearsAgo", { years: entry.yearsAgo })}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
