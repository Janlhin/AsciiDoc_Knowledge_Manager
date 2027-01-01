import { useRef, useState, type ChangeEvent } from "react";
import { useApp } from "@app/AppContext";
import { confirmAction } from "@core/confirm";
import { saveTextFile } from "@core/export";
import { useI18n } from "@core/i18n";
import {
  applySettingsSnapshot,
  exportSettingsSnapshot,
  resetCurrentVaultLayout,
  rollbackSettingsSnapshot,
  SNAPSHOT_SECTIONS,
  validateSettingsSnapshot,
  type SettingsSnapshot,
  type SnapshotSectionId,
} from "@core/settingsSnapshot";

interface RollbackState {
  before: SettingsSnapshot;
  after: SettingsSnapshot;
  vaultPath: string | null;
}

/**
 * Issue #386 — Settings → About snapshot controls.
 *
 * Export writes a strict-whitelist JSON with no secrets, tokens, trust tables
 * or absolute vault paths. Import validates the schema before any write, asks
 * for a second confirmation, applies only the checked sections, and keeps a
 * one-click rollback of the previous state. The layout reset touches only the
 * active vault's per-vault workspace key.
 */
export function SettingsSnapshotSection() {
  const app = useApp();
  const t = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<SettingsSnapshot | null>(null);
  const [selected, setSelected] = useState<SnapshotSectionId[]>(() =>
    SNAPSHOT_SECTIONS.map((s) => s.id),
  );
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rollback, setRollback] = useState<RollbackState | null>(null);

  const currentVaultPath = (): string | null =>
    typeof app.vault.getVaultPath === "function" ? app.vault.getVaultPath() : null;

  const onExport = async () => {
    setStatus(null);
    setError(null);
    try {
      const snapshot = exportSettingsSnapshot(currentVaultPath());
      const result = await saveTextFile(JSON.stringify(snapshot, null, 2), {
        suggestedName: "adkm-settings-snapshot.json",
        filterName: "JSON",
        extensions: ["json"],
      });
      setStatus(result === "saved" ? t("settings.snapshotExportDone") : t("settings.snapshotExportCancelled"));
    } catch {
      setError(t("settings.snapshotExportCancelled"));
    }
  };

  const onImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setStatus(null);
    setError(null);
    setPending(null);
    try {
      const text = await file.text();
      const validated = validateSettingsSnapshot(text);
      if (!validated.ok) {
        setError(t("settings.snapshotImportInvalid"));
        return;
      }
      setSelected(SNAPSHOT_SECTIONS.map((s) => s.id));
      setPending(validated.snapshot);
    } catch {
      setError(t("settings.snapshotImportInvalid"));
    }
  };

  const toggleSection = (id: SnapshotSectionId) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const confirmImport = async () => {
    if (pending === null || selected.length === 0) return;
    const ok = await confirmAction(
      t("settings.snapshotImportConfirm"),
      t("settings.snapshotImportTitle"),
    );
    if (!ok) {
      setPending(null);
      return;
    }
    const vaultPath = currentVaultPath();
    const before = exportSettingsSnapshot(vaultPath);
    applySettingsSnapshot(pending, selected, vaultPath, app.workspace.state);
    const after = exportSettingsSnapshot(vaultPath);
    setRollback({ before, after, vaultPath });
    setPending(null);
    setError(null);
    setStatus(t("settings.snapshotImportDone", { n: selected.length }));
  };

  const onResetLayout = async () => {
    const ok = await confirmAction(
      t("settings.snapshotResetConfirm"),
      t("settings.snapshotResetLayout"),
    );
    if (!ok) return;
    const vaultPath = currentVaultPath();
    const before = exportSettingsSnapshot(vaultPath);
    resetCurrentVaultLayout(vaultPath, app.workspace.state);
    const after = exportSettingsSnapshot(vaultPath);
    setRollback({ before, after, vaultPath });
    setError(null);
    setStatus(t("settings.snapshotResetDone"));
  };

  const onRollback = () => {
    if (rollback === null) return;
    rollbackSettingsSnapshot(rollback.before, rollback.after, rollback.vaultPath, app.workspace.state);
    setRollback(null);
    setError(null);
    setStatus(t("settings.snapshotRollbackDone"));
  };

  return (
    <section>
      <h3 className="settings-subheader" data-testid="settings-subheader-snapshot">
        {t("settings.snapshotHeading")}
      </h3>
      <div className="settings-note">{t("settings.snapshotDesc")}</div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.snapshotExport")}</div>
          <div className="setting-desc">{t("settings.snapshotExportDesc")}</div>
        </div>
        <button
          className="settings-action-btn"
          type="button"
          data-testid="settings-snapshot-export"
          onClick={() => void onExport()}
        >
          {t("settings.snapshotExport")}
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.snapshotImport")}</div>
          <div className="setting-desc">{t("settings.snapshotImportDesc")}</div>
        </div>
        <div className="settings-snapshot-import-trigger">
          <button
            className="settings-action-btn"
            type="button"
            data-testid="settings-snapshot-import"
            onClick={() => fileRef.current?.click()}
          >
            {t("settings.snapshotImport")}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => void onImportFile(e)}
          />
        </div>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.snapshotResetLayout")}</div>
          <div className="setting-desc">{t("settings.snapshotResetLayoutDesc")}</div>
        </div>
        <button
          className="settings-action-btn"
          type="button"
          data-testid="settings-snapshot-reset-layout"
          onClick={() => void onResetLayout()}
        >
          {t("settings.snapshotResetLayout")}
        </button>
      </div>

      {pending !== null && (
        <div className="settings-snapshot-import-panel" data-testid="settings-snapshot-import-panel">
          <div className="settings-snapshot-section-list">
            {SNAPSHOT_SECTIONS.map((section) => (
              <label
                key={section.id}
                className="settings-snapshot-section-row"
                data-testid={`settings-snapshot-section-${section.id}`}
              >
                <input
                  type="checkbox"
                  checked={selected.includes(section.id)}
                  onChange={() => toggleSection(section.id)}
                />
                <span>{t(section.labelKey)}</span>
              </label>
            ))}
          </div>
          <div className="settings-snapshot-import-actions">
            <button
              className="settings-action-btn"
              type="button"
              data-testid="settings-snapshot-import-confirm"
              onClick={() => void confirmImport()}
            >
              {t("settings.snapshotConfirmImport")}
            </button>
            <button
              className="settings-action-btn"
              type="button"
              data-testid="settings-snapshot-import-cancel"
              onClick={() => setPending(null)}
            >
              {t("settings.snapshotCancelImport")}
            </button>
          </div>
        </div>
      )}

      {status !== null && (
        <div className="settings-snapshot-notice" data-testid="settings-snapshot-status">
          {status}
        </div>
      )}
      {error !== null && (
        <div className="settings-snapshot-error" data-testid="settings-snapshot-error">
          {error}
        </div>
      )}
      {rollback !== null && (
        <div className="settings-snapshot-rollback-row">
          <button
            className="settings-action-btn"
            type="button"
            data-testid="settings-snapshot-rollback"
            onClick={onRollback}
          >
            {t("settings.snapshotRollback")}
          </button>
          <span className="settings-snapshot-desc">{t("settings.snapshotRollbackDesc")}</span>
        </div>
      )}
    </section>
  );
}
