/**
 * Issue #384 — one card summarizing the vault's health, with click-through to
 * the view behind each count and CSV / JSON / Markdown export of the exact
 * current report. Pure consumer of the reports on `workspace`.
 */
import { useMemo } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { saveTextFile } from "@core/export";
import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";
import {
  VAULT_HEALTH_METRICS,
  buildVaultHealthDigest,
  exportVaultHealthDigest,
  type VaultHealthExportFormat,
  type VaultHealthTarget,
} from "@core/vaultHealth";
import { runVaultHealthDigest } from "./vaultHealthCommands";
import "./vaulthealth.scss";

export function VaultHealthView() {
  const app = useApp();
  const t = useI18n();
  const referenceReport = useStore(app.workspace.referenceReport);
  const docAuditReport = useStore(app.workspace.docAuditReport);
  const revision = useStore(app.metadata.revision);

  const digest = useMemo(
    () => buildVaultHealthDigest({
      referenceReport,
      docAuditReport,
      graphNodes: app.metadata.getGraph().nodes,
    }),
    [referenceReport, docAuditReport, app.metadata, revision],
  );

  const openTarget = (target: VaultHealthTarget) => {
    if (target === "refcheck") app.workspace.openReferenceCheck();
    else if (target === "graph") app.workspace.openGraph();
    else app.workspace.openDocAudit();
  };

  const onExport = (format: VaultHealthExportFormat) => {
    const file = exportVaultHealthDigest(digest, format);
    void saveTextFile(file.content, {
      suggestedName: file.suggestedName,
      filterName: file.filterName,
      extensions: file.extensions,
    });
  };

  return (
    <div className="vaulthealth-view markdown-reading-view" data-testid="vault-health-view">
      <header className="vaulthealth-header">
        <div className="vaulthealth-heading">
          <h2>{t("vaultHealth.title")}</h2>
          <span className="vaulthealth-subtitle">
            {t("vaultHealth.subtitle", { n: digest.filesScanned })}
          </span>
        </div>
        <div className="vaulthealth-actions">
          {(["csv", "json", "markdown"] as const).map((fmt) => (
            <button
              key={fmt}
              type="button"
              className="vaulthealth-export"
              data-testid={`vault-health-export-${fmt}`}
              title={t(`vaultHealth.export.${fmt}` as Parameters<typeof t>[0])}
              onClick={() => onExport(fmt)}
            >
              {t(`vaultHealth.export.${fmt}` as Parameters<typeof t>[0])}
            </button>
          ))}
          <button
            type="button"
            className="vaulthealth-run"
            data-testid="vault-health-run"
            onClick={() => void runVaultHealthDigest(app)}
          >
            <Icon name="list" size={14} />
            <span>{t("vaultHealth.rerun")}</span>
          </button>
        </div>
      </header>
      <div className="vaulthealth-card">
        {VAULT_HEALTH_METRICS.map((metric) => (
          <button
            key={metric.key}
            type="button"
            className={`vaulthealth-metric vaulthealth-metric-${metric.key}`}
            data-testid={`vault-health-metric-${metric.key}`}
            title={t("vaultHealth.openView")}
            onClick={() => openTarget(metric.target)}
          >
            <span className="vaulthealth-metric-count">{digest.counts[metric.key]}</span>
            <span className="vaulthealth-metric-label">{t(metric.labelKey)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
