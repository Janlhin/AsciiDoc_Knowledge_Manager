/**
 * Issue #476 — Settings → Plugins → "Check Obsidian config" (read-only preflight).
 *
 * Thin UI over `core/obsidianConfigCheck`: runs the read-only scan on demand,
 * lists every `.obsidian/` file under its fidelity class (full / partial with
 * unknown keys kept / read-only ignored / unrecognized), names the ignored
 * top-level keys, and exports the Markdown report through the shared save
 * dialog (`core/export`). There is intentionally no write-back / one-click
 * migration action — the scan never calls `writeConfig`.
 */
import { useState } from "react";
import { useApp } from "@app/AppContext";
import { saveTextFile } from "@core/export";
import { useI18n, type I18nKey } from "@core/i18n";
import {
  OBSIDIAN_FIDELITY_ORDER,
  renderObsidianConfigReport,
  scanObsidianConfig,
  type ObsidianConfigEntry,
  type ObsidianConfigFidelity,
  type ObsidianConfigIssue,
  type ObsidianConfigReport,
} from "@core/obsidianConfigCheck";

const FIDELITY_LABEL_KEY: Record<ObsidianConfigFidelity, I18nKey> = {
  full: "settings.obsidianConfigFidelityFull",
  partial: "settings.obsidianConfigFidelityPartial",
  ignored: "settings.obsidianConfigFidelityIgnored",
  unknown: "settings.obsidianConfigFidelityUnknown",
};

const FIDELITY_HINT_KEY: Record<ObsidianConfigFidelity, I18nKey> = {
  full: "settings.obsidianConfigHintFull",
  partial: "settings.obsidianConfigHintPartial",
  ignored: "settings.obsidianConfigHintIgnored",
  unknown: "settings.obsidianConfigHintUnknown",
};

const ISSUE_KEY: Record<ObsidianConfigIssue, I18nKey> = {
  "invalid-json": "settings.obsidianConfigIssue.invalid-json",
  "unexpected-shape": "settings.obsidianConfigIssue.unexpected-shape",
  unreadable: "settings.obsidianConfigIssue.unreadable",
};

const REPORT_FILE = "obsidian-config-report.md";

function ObsidianConfigEntryRow({ entry }: { entry: ObsidianConfigEntry }) {
  const t = useI18n();
  return (
    <div
      className="obsidian-config-entry"
      data-testid="obsidian-config-entry"
      data-path={entry.path}
      data-fidelity={entry.fidelity}
    >
      <code className="obsidian-config-path">{entry.path}</code>
      {entry.owner !== null && <span className="obsidian-config-owner">{entry.owner}</span>}
      {entry.issue !== undefined && (
        <span className="obsidian-config-issue">{t(ISSUE_KEY[entry.issue])}</span>
      )}
      {entry.fidelity === "partial" && entry.managedKeys.length > 0 && (
        <span className="obsidian-config-keys">
          {t("settings.obsidianConfigKeysManaged", { keys: entry.managedKeys.join(", ") })}
        </span>
      )}
      {entry.fidelity === "partial" && entry.preservedKeys.length > 0 && (
        <span className="obsidian-config-keys">
          {t("settings.obsidianConfigKeysPreserved", { keys: entry.preservedKeys.join(", ") })}
        </span>
      )}
    </div>
  );
}

export function ObsidianConfigCheckCard() {
  const app = useApp();
  const t = useI18n();
  const [report, setReport] = useState<ObsidianConfigReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      setReport(await scanObsidianConfig(app.vault.adapter));
    } catch (err) {
      setReport(null);
      setError(String(err));
    } finally {
      setScanning(false);
    }
  };

  const exportReport = async () => {
    if (report === null) return;
    const markdown = renderObsidianConfigReport(report, { generatedAt: new Date() });
    try {
      await saveTextFile(markdown, {
        suggestedName: REPORT_FILE,
        filterName: "Markdown",
        extensions: ["md"],
      });
    } catch (err) {
      setError(String(err));
    }
  };

  const hasContent =
    report !== null && (report.entries.length > 0 || report.adkmOwnedTopLevel.length > 0);

  return (
    <div className="obsidian-config-check" data-testid="obsidian-config-check">
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.obsidianConfigCheck")}</div>
          <div className="setting-desc">{t("settings.obsidianConfigCheckDesc")}</div>
        </div>
        <div className="obsidian-config-actions">
          <button
            className="settings-action-btn"
            type="button"
            disabled={scanning}
            data-testid="obsidian-config-check-run"
            onClick={() => void scan()}
          >
            {t(scanning ? "settings.obsidianConfigCheckRunning" : "settings.obsidianConfigCheckRun")}
          </button>
          {hasContent && (
            <button
              className="settings-action-btn"
              type="button"
              data-testid="obsidian-config-check-export"
              onClick={() => void exportReport()}
            >
              {t("settings.obsidianConfigCheckExport")}
            </button>
          )}
        </div>
      </div>

      {error !== null && (
        <div className="obsidian-config-issue" data-testid="obsidian-config-check-error">
          {t("settings.obsidianConfigCheckError", { error })}
        </div>
      )}

      {report !== null && !hasContent && (
        <div className="settings-empty" data-testid="obsidian-config-check-empty">
          {t("settings.obsidianConfigCheckEmpty")}
        </div>
      )}

      {report !== null && hasContent && (
        <div className="obsidian-config-report" data-testid="obsidian-config-check-report">
          {OBSIDIAN_FIDELITY_ORDER.map((fidelity) => {
            const rows = report.entries.filter((item) => item.fidelity === fidelity);
            if (rows.length === 0) return null;
            return (
              <div
                className="obsidian-config-group"
                key={fidelity}
                data-testid={`obsidian-config-group-${fidelity}`}
              >
                <div className="obsidian-config-group-title">
                  <span>{t(FIDELITY_LABEL_KEY[fidelity])}</span>
                  <span className="obsidian-config-count">{rows.length}</span>
                </div>
                <div className="obsidian-config-group-hint">{t(FIDELITY_HINT_KEY[fidelity])}</div>
                {rows.map((row) => (
                  <ObsidianConfigEntryRow key={row.path} entry={row} />
                ))}
              </div>
            );
          })}
          {report.ignoredTopLevel.length > 0 && (
            <div className="obsidian-config-summary" data-testid="obsidian-config-check-ignored">
              <span className="obsidian-config-summary-label">
                {t("settings.obsidianConfigIgnoredTopLevel")}
              </span>
              {report.ignoredTopLevel.map((name) => (
                <code className="obsidian-config-key" key={name}>
                  {name}
                </code>
              ))}
            </div>
          )}
          {report.adkmOwnedTopLevel.length > 0 && (
            <div
              className="obsidian-config-summary"
              data-testid="obsidian-config-check-adkm-owned"
            >
              <span className="obsidian-config-summary-label">
                {t("settings.obsidianConfigAdkmOwned", {
                  list: report.adkmOwnedTopLevel.join(", "),
                })}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
