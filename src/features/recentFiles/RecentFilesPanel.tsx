/**
 * Issue #382 — right-sidebar "Recently modified" panel.
 * Read-only: walks `app.vault.tree` (indexed FileNode.mtime), groups entries by
 * local calendar day and opens a note on click via `workspace.openFile`.
 */
import { useMemo } from "react";
import { useApp } from "@app/AppContext";
import { excludedRaw } from "@core/excludedFiles";
import { useI18n } from "@core/i18n";
import {
  beginRecentFilesSession,
  collectRecentFiles,
  recentFilesMode,
  recentFilesWindowDays,
  setRecentFilesMode,
} from "@core/recentFiles";
import { useStore } from "@core/store";
import "./recentFiles.scss";

export function RecentFilesPanel() {
  const app = useApp();
  const t = useI18n();
  const tree = useStore(app.vault.tree);
  useStore(excludedRaw); // re-group when excluded-files patterns change
  const mode = useStore(recentFilesMode);
  const windowDays = useStore(recentFilesWindowDays);
  const since = useMemo(
    () => beginRecentFilesSession(app.vault.getVaultPath()),
    [app],
  );
  const groups = collectRecentFiles(tree, {
    mode,
    windowDays,
    since,
    now: Date.now(),
  });

  const emptyMessage =
    mode === "recent" && windowDays === 0
      ? t("recentFiles.disabled")
      : mode === "since-last-open" && since === null
        ? t("recentFiles.noBaseline")
        : t("recentFiles.empty");

  return (
    <div className="recent-files-panel" data-testid="recent-files-panel">
      <div className="recent-files-modes" role="group" aria-label={t("app.tabRecentFiles")}>
        <button
          className={`recent-files-mode${mode === "recent" ? " is-active" : ""}`}
          type="button"
          aria-pressed={mode === "recent"}
          data-testid="recent-files-mode-recent"
          onClick={() => setRecentFilesMode("recent")}
        >
          {t("recentFiles.modeRecent", { days: windowDays })}
        </button>
        <button
          className={`recent-files-mode${mode === "since-last-open" ? " is-active" : ""}`}
          type="button"
          aria-pressed={mode === "since-last-open"}
          data-testid="recent-files-mode-since-last-open"
          onClick={() => setRecentFilesMode("since-last-open")}
        >
          {t("recentFiles.modeSinceLastOpen")}
        </button>
      </div>
      <div className="recent-files-scroll">
        {groups.length === 0 ? (
          <div className="recent-files-empty" data-testid="recent-files-empty">
            {emptyMessage}
          </div>
        ) : (
          groups.map((group) => (
            <section
              className="recent-files-day"
              key={group.dayKey}
              data-testid="recent-files-day-group"
              data-day={group.dayKey}
            >
              <div className="recent-files-day-header">
                <span className="recent-files-day-label">{group.dayKey}</span>
                <span className="recent-files-day-count">{group.entries.length}</span>
              </div>
              {group.entries.map((entry) => {
                const slash = entry.path.lastIndexOf("/");
                const folder = slash >= 0 ? entry.path.slice(0, slash) : "";
                const name = slash >= 0 ? entry.path.slice(slash + 1) : entry.path;
                return (
                  <button
                    className="recent-files-entry"
                    key={entry.path}
                    type="button"
                    title={entry.path}
                    data-testid="recent-files-entry"
                    data-path={entry.path}
                    onClick={() => app.workspace.openFile(entry.path)}
                  >
                    <span className="recent-files-entry-name">{name}</span>
                    {folder && <span className="recent-files-entry-folder">{folder}</span>}
                    <span className="recent-files-entry-clock">{entry.clock}</span>
                  </button>
                );
              })}
            </section>
          ))
        )}
      </div>
    </div>
  );
}
