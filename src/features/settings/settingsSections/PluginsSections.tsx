import { Fragment, useEffect, useRef, useState } from "react";
import { useApp, type GapEntry, type ObsidianPluginReport } from "@app/AppContext";
import { Icon } from "@app/icons";
import { confirmAction } from "@core/confirm";
import { getCommandName, hotkeyFromEvent, formatHotkey } from "@core/commands";
import { loadPinnedCommands, setPinnedCommands } from "@core/commandMru";
import {
  DEFAULT_COMPAT_GAP_LOG_LIMIT,
  MAX_COMPAT_GAP_LOG_LIMIT,
  MIN_COMPAT_GAP_LOG_LIMIT,
  compatGapLogLimit,
  setCompatGapLogLimit,
} from "@core/compatGapLogLimit";
import {
  useI18n,
  type I18nKey,
} from "@core/i18n";
import type { Command } from "@core/types";
import {
  getPluginDescription,
  getPluginName,
  type PluginManager,
  type PluginSettingsSection,
  type PluginSource,
} from "@core/plugins";
import { pluginWarningsMuted, setPluginWarningsMuted } from "@core/pluginWarnings";
import {
  DEFAULT_PLUGIN_DENIAL_LOG_MAX,
  PLUGIN_DENIAL_LOG_MAX_CAP,
  clearPluginDenialLog,
  formatPluginDenialTime,
  pluginDenialLog,
  pluginDenialLogMax,
  resetPluginDenialLogMax,
  setPluginDenialLogMax,
} from "@core/pluginDenialLog";
import {
  REVOCABLE_PLUGIN_PERMISSIONS,
  type RevocablePluginPermission,
} from "@core/pluginPermissions";
import { CommandChainManager } from "./CommandChainsSection";

import { Store, useStore } from "@core/store";
import { pluginSafeMode, setPluginSafeMode } from "@core/pluginSafeMode";
import { formatCompatDiagnosticsMarkdown, groupGapsByScope, summarizePluginReport } from "../compatDiagnostics";
import { setCompatGapLogLimit as setBatch3CompatGapLogLimit } from "@core/settingsBatch3";
import {
  PLUGIN_BUNDLES,
  readProfileStore,
  resolveBuiltinStates,
  resolveProfile,
  writeProfileStore,
  type BundleId,
  type PluginProfileStore,
} from "../pluginProfiles";
import {
  CORE_PLUGIN_ROWS,
  corePluginRowForBuiltin,
} from "../corePluginRows";
import { resolveSettingsSection } from "../settingsIa";
import { ObsidianConfigCheckCard } from "./ObsidianConfigCheck";

export { PluginIssueBanner, PluginsSection, PluginSettingsBody, HotkeysSection, CommandPaletteSection };

/* ---------------- Plugin failure banner (issue #71/#72) ---------------- */

/**
 * Persistent recovery entry for failed plugins. Intentionally independent of
 * `pluginWarningsMuted`: muting the disable confirmation must never hide the
 * failure signal or the one-click reset.
 */
function PluginIssueBanner({ onReset }: { onReset: () => void }) {
  const app = useApp();
  const t = useI18n();
  useStore(app.plugins.revision);
  const issues = app.plugins.getIssues();
  if (issues.length === 0) return null;

  return (
    <div className="settings-plugin-issue-banner" data-testid="settings-plugin-issue-banner">
      <div className="settings-plugin-issue-info">
        <div className="settings-plugin-issue-title" data-testid="settings-plugin-issue-count">
          {t("settings.pluginIssueBanner", { n: issues.length })}
        </div>
        <div className="settings-plugin-issue-detail" data-testid="settings-plugin-issue-detail">
          {issues.map((issue) => `${getPluginName(issue.plugin)}: ${issue.message}`).join(" · ")}
        </div>
      </div>
      <button
        className="settings-action-btn"
        type="button"
        data-testid="settings-plugin-issue-reset"
        onClick={onReset}
      >
        {t("settings.resetCorePlugins")}
      </button>
    </div>
  );
}

/* ---------------- #403: runtime permission downgrade panel ---------------- */

const REVOCABLE_LABEL_KEY: Record<RevocablePluginPermission, I18nKey> = {
  network: "settings.pluginPermission.network",
  clipboard: "settings.pluginPermission.clipboard",
  "vault.write": "settings.pluginPermission.vaultWrite",
};

/**
 * Per-external-plugin permission panel: revoke declared capabilities one by
 * one (runtime downgrade, the plugin stays enabled), warn that revoked calls
 * fail, and offer a single-plugin reset. Overrides can only narrow — a
 * capability the manifest never declared is shown disabled, never grantable.
 */
function ExternalPluginPermissions({
  pluginId,
  pluginName,
}: {
  pluginId: string;
  pluginName: string;
}) {
  const app = useApp();
  const t = useI18n();
  const denials = useStore(pluginDenialLog);
  const state = app.plugins.getPermissionState(pluginId);
  const declared = new Set(state.declared);
  const revoked = new Set(state.revoked);
  const anyRevoked = state.revoked.length > 0;
  const denialCount = denials.filter((entry) => entry.pluginId === pluginId).length;

  return (
    <div className="plugin-permissions-panel" data-testid={`plugin-permissions-panel-${pluginId}`}>
      <div className="plugin-permissions-head">
        <span className="plugin-permissions-hint">{t("settings.pluginPermissionsHint")}</span>
        <span
          className="plugin-permissions-denials"
          data-testid={`plugin-denial-count-${pluginId}`}
        >
          {t("settings.pluginDenialsForPlugin", { n: denialCount })}
        </span>
      </div>
      <div className="plugin-permissions-declared" data-testid={`plugin-permissions-declared-${pluginId}`}>
        {state.declared.length > 0
          ? t("settings.pluginPermissionsDeclared", { list: state.declared.join(", ") })
          : t("settings.pluginNoDeclaredPermissions")}
      </div>
      {anyRevoked && (
        <div
          className="plugin-permission-warning"
          role="alert"
          data-testid={`plugin-permission-warning-${pluginId}`}
        >
          {t("settings.pluginPermissionsRevokedWarning", { name: pluginName })}
        </div>
      )}
      <div className="plugin-permissions-list">
        {REVOCABLE_PLUGIN_PERMISSIONS.map((permission) => {
          const isDeclared = declared.has(permission);
          const isRevoked = revoked.has(permission);
          const granted = isDeclared && !isRevoked;
          return (
            <div
              className="plugin-permission-row"
              key={permission}
              data-testid={`plugin-permission-row-${pluginId}-${permission}`}
            >
              <div className="plugin-permission-info">
                <div className="plugin-permission-name">
                  {t(REVOCABLE_LABEL_KEY[permission])}
                  <code className="plugin-permission-code">{permission}</code>
                </div>
                {!isDeclared && (
                  <div className="plugin-permission-note">
                    {t("settings.pluginPermissionUndeclared")}
                  </div>
                )}
                {isRevoked && (
                  <div
                    className="plugin-permission-note is-revoked"
                    data-testid={`plugin-permission-revoked-${pluginId}-${permission}`}
                  >
                    {t("settings.pluginPermissionRevokedTag")}
                  </div>
                )}
              </div>
              <button
                className={`settings-toggle${granted ? " is-on" : ""}`}
                role="switch"
                type="button"
                aria-checked={granted}
                aria-label={t("settings.pluginPermissionToggle", {
                  permission,
                  name: pluginName,
                })}
                disabled={!isDeclared}
                aria-disabled={!isDeclared}
                data-testid={`plugin-permission-toggle-${pluginId}-${permission}`}
                onClick={() => {
                  if (!isDeclared) return;
                  if (isRevoked) app.plugins.restorePluginPermission(pluginId, permission);
                  else app.plugins.revokePluginPermission(pluginId, permission);
                }}
              >
                <span className="settings-toggle-thumb" />
              </button>
            </div>
          );
        })}
      </div>
      <div className="plugin-permissions-footer">
        <button
          className="settings-action-btn"
          type="button"
          disabled={!anyRevoked}
          data-testid={`plugin-permissions-reset-${pluginId}`}
          onClick={() => app.plugins.resetPluginPermissions(pluginId)}
        >
          {t("settings.pluginPermissionsReset")}
        </button>
      </div>
    </div>
  );
}

/* ---------------- #403: capability denial audit log ---------------- */

/** Timestamped denials with counts; bounded by `geode.pluginDenialLogMax`. */
function PluginDenialLogPanel() {
  const t = useI18n();
  const log = useStore(pluginDenialLog);
  const max = useStore(pluginDenialLogMax);
  // Newest first: an audit log is read from the latest event backwards.
  const entries = [...log].reverse();

  return (
    <div className="settings-card plugin-denial-log" data-testid="plugin-denial-log">
      <div className="plugin-denial-head">
        <div className="setting-name">{t("settings.pluginDenialLogTitle")}</div>
        <span className="plugin-denial-count" data-testid="plugin-denial-log-count">
          {t("settings.pluginDenialLogCount", { n: log.length })}
        </span>
      </div>
      <div className="setting-desc">{t("settings.pluginDenialLogDesc")}</div>
      <div className="setting-item plugin-denial-max-row">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pluginDenialLogMax")}</div>
          <div className="setting-desc">
            {t("settings.pluginDenialLogMaxDesc", { n: DEFAULT_PLUGIN_DENIAL_LOG_MAX })}
          </div>
        </div>
        <input
          className="settings-text-input plugin-denial-max-input"
          type="number"
          min={1}
          max={PLUGIN_DENIAL_LOG_MAX_CAP}
          step={1}
          value={max}
          aria-label={t("settings.pluginDenialLogMax")}
          data-testid="settings-plugin-denial-log-max"
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(parsed)) setPluginDenialLogMax(parsed);
          }}
        />
      </div>
      <div className="plugin-denial-actions">
        <button
          className="settings-action-btn"
          type="button"
          disabled={log.length === 0}
          data-testid="settings-plugin-denial-log-clear"
          onClick={() => clearPluginDenialLog()}
        >
          {t("settings.pluginDenialLogClear")}
        </button>
        <button
          className="settings-action-btn"
          type="button"
          data-testid="settings-plugin-denial-log-reset"
          onClick={() => resetPluginDenialLogMax()}
        >
          {t("settings.pluginDenialLogResetMax")}
        </button>
      </div>
      {entries.length === 0 ? (
        <div className="settings-empty" data-testid="plugin-denial-log-empty">
          {t("settings.pluginDenialLogEmpty")}
        </div>
      ) : (
        <div className="plugin-denial-list" data-testid="plugin-denial-log-list">
          {entries.map((entry, index) => (
            <div
              className="plugin-denial-entry"
              key={`${entry.at}-${entry.pluginId}-${entry.permission}-${index}`}
              data-testid={`plugin-denial-entry-${index}`}
            >
              <time className="plugin-denial-time" dateTime={new Date(entry.at).toISOString()}>
                {formatPluginDenialTime(entry.at)}
              </time>
              <span className="plugin-denial-plugin">
                {entry.pluginName ? `${entry.pluginName} (${entry.pluginId})` : entry.pluginId}
              </span>
              <code className="plugin-denial-permission">{entry.permission}</code>
              <span className="plugin-denial-reason">
                {t(
                  entry.reason === "revoked"
                    ? "settings.pluginDenialReasonRevoked"
                    : "settings.pluginDenialReasonUndeclared",
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- Compatibility diagnostics (issue #480) ---------------- */

/** Fallback for hand-built app mocks in tests that predate obsidianGapLog. */
const EMPTY_GAP_LOG: Store<ReadonlyArray<GapEntry>> = new Store<ReadonlyArray<GapEntry>>([]);

const OBSIDIAN_STATUS_KEY: Record<ObsidianPluginReport["status"], I18nKey> = {
  enabled: "settings.compatStatusEnabled",
  disabled: "settings.compatStatusDisabled",
  failed: "settings.compatStatusFailed",
  skipped: "settings.compatStatusSkipped",
};

/**
 * Settings → Plugin management → Compatibility diagnostics: the obsidian load
 * report plus the append-only gap log grouped by scope (read without draining
 * the loader's pending report), a Markdown export for issue filing, and the
 * `adkm.compat.gapLogLimit` ring capacity control.
 */
function CompatDiagnostics({ report }: { report: ReadonlyArray<ObsidianPluginReport> }) {
  const app = useApp();
  const t = useI18n();
  const gaps = useStore(app.obsidianGapLog ?? EMPTY_GAP_LOG);
  const limit = useStore(compatGapLogLimit);
  const [limitDraft, setLimitDraft] = useState(String(limit));
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => {
    setLimitDraft(String(limit));
  }, [limit]);
  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  const summary = summarizePluginReport(report);
  const groups = groupGapsByScope(gaps);
  const failedOrSkipped = summary.failed + summary.skipped;

  const commitLimit = () => {
    const next = setCompatGapLogLimit(
      limitDraft.trim() === "" ? DEFAULT_COMPAT_GAP_LOG_LIMIT : Number(limitDraft),
    );
    // Keep the #482 settings-batch3 mirror store in sync (same localStorage key).
    setBatch3CompatGapLogLimit(next);
    setLimitDraft(String(next));
  };
  const copyMarkdown = () => {
    const markdown = formatCompatDiagnosticsMarkdown(report, gaps);
    void navigator.clipboard
      ?.writeText(markdown)
      .then(() => {
        setCopied(true);
        if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  return (
    <div className="compat-diagnostics" data-testid="compat-diagnostics">
      <h3 className="settings-subheader" data-testid="compat-diagnostics-heading">
        {t("settings.compatDiagnostics")}
      </h3>
      <p className="settings-note">{t("settings.compatDiagnosticsDesc")}</p>
      <div className="compat-diagnostics-toolbar">
        <span className="compat-diagnostics-summary" data-testid="compat-diagnostics-summary">
          {t("settings.compatDiagnosticsSummary", {
            plugins: summary.total,
            enabled: summary.enabled,
            failed: failedOrSkipped,
            gaps: gaps.length,
          })}
        </span>
        <button
          className="settings-action-btn"
          type="button"
          data-testid="compat-diagnostics-copy"
          onClick={copyMarkdown}
        >
          {t(copied ? "settings.compatCopied" : "settings.compatCopyMarkdown")}
        </button>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.compatGapLogLimit")}</div>
          <div className="setting-desc">{t("settings.compatGapLogLimitDesc")}</div>
        </div>
        <input
          className="compat-gap-limit-input"
          type="number"
          min={MIN_COMPAT_GAP_LOG_LIMIT}
          max={MAX_COMPAT_GAP_LOG_LIMIT}
          step={1}
          value={limitDraft}
          aria-label={t("settings.compatGapLogLimit")}
          data-testid="settings-compat-gap-log-limit"
          onChange={(e) => setLimitDraft(e.target.value)}
          onBlur={commitLimit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitLimit();
          }}
        />
      </div>

      <h4 className="compat-diagnostics-subtitle">{t("settings.compatPluginStatusTitle")}</h4>
      {report.length === 0 ? (
        <div className="settings-empty" data-testid="compat-diagnostics-plugins-empty">
          {t("settings.compatDiagnosticsNoPlugins")}
        </div>
      ) : (
        <div className="plugin-list" data-testid="compat-diagnostics-plugins">
          {report.map((r) => (
            <div
              className="plugin-item compat-plugin-row"
              key={r.id}
              data-testid={`compat-plugin-row-${r.id}`}
            >
              <div className="plugin-info">
                <div className="plugin-name">
                  {r.id}
                  <span
                    className={`plugin-error-status compat-status-${r.status}`}
                    data-testid={`compat-plugin-status-${r.id}`}
                  >
                    {t(OBSIDIAN_STATUS_KEY[r.status])}
                  </span>
                </div>
                {r.detail && (
                  <div
                    className="plugin-error-reason"
                    data-testid={`compat-plugin-detail-${r.id}`}
                  >
                    {r.detail}
                  </div>
                )}
                {r.minAppWarning && (
                  <div className="plugin-warning" data-testid={`compat-plugin-minapp-${r.id}`}>
                    {r.minAppWarning}
                  </div>
                )}
                {r.permissionWarning && (
                  <div className="plugin-warning" data-testid={`compat-plugin-perm-${r.id}`}>
                    {r.permissionWarning}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <h4 className="compat-diagnostics-subtitle">{t("settings.compatGapTableTitle")}</h4>
      {groups.length === 0 ? (
        <div className="settings-empty" data-testid="compat-diagnostics-gaps-empty">
          {t("settings.compatDiagnosticsNoGaps")}
        </div>
      ) : (
        <div className="compat-gap-groups" data-testid="compat-diagnostics-gaps">
          {groups.map((group) => (
            <div
              className="compat-gap-group"
              key={group.scope}
              data-testid={`compat-gap-group-${group.scope}`}
            >
              <div className="compat-gap-scope">
                <span>{group.scope}</span>
                <span className="compat-gap-count">
                  {t("settings.compatGapCount", { n: group.gaps.length })}
                </span>
              </div>
              <table className="compat-gap-table">
                <thead>
                  <tr>
                    <th>{t("settings.compatGapApiColumn")}</th>
                    <th>{t("settings.compatGapDetailColumn")}</th>
                  </tr>
                </thead>
                <tbody>
                  {group.gaps.map((gap) => (
                    <tr
                      key={gap.api}
                      data-testid={`compat-gap-row-${group.scope}-${gap.api}`}
                    >
                      <td>
                        <code>{gap.api}</code>
                      </td>
                      <td>{gap.detail ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- Core plugins & Plugins (single management page) ---------------- */

/** Badge label key per plugin source ("builtin" reads as "core" in the UI). */
const SOURCE_LABEL_KEY: Record<PluginSource, I18nKey> = {
  builtin: "settings.sourceBadgeBuiltin",
  external: "settings.sourceBadgeExternal",
  obsidian: "settings.sourceBadgeObsidian",
};

function PluginsSection({
  setSection,
  onReset,
}: {
  setSection: (section: string) => void;
  onReset: () => void;
}) {
  const app = useApp();
  const t = useI18n();
  useStore(app.plugins.revision); // re-render on enable/disable/register
  const pendingExternal = useStore(app.plugins.pendingExternal);
  const obsidianReport = useStore(app.obsidianLoadReport);
  const warningsMuted = useStore(pluginWarningsMuted);
  const safeMode = useStore(pluginSafeMode);
  const [coreQuery, setCoreQuery] = useState("");
  const [profileVersion, setProfileVersion] = useState(0);
  void profileVersion; // forces a re-render after profile writes
  const vaultRoot = app.vault?.getVaultPath?.() ?? "";
  const profileStore = readProfileStore();
  const resolvedProfile = resolveProfile(vaultRoot, profileStore);
  const globalProfile = profileStore.global;
  const vaultProfile = Object.hasOwn(profileStore.vaults, vaultRoot)
    ? profileStore.vaults[vaultRoot]
    : undefined;
  const applyProfileStore = (next: PluginProfileStore) => {
    writeProfileStore(next);
    const states = resolveBuiltinStates(vaultRoot, next);
    app.plugins.setBuiltinDefaults?.(states);
    void app.plugins.applyBuiltinProfile?.(states);
    setProfileVersion((v) => v + 1);
  };
  /** Individual core-plugin toggles become profile overrides so they outrank
   *  bundle defaults without freezing template selection or writing the legacy key. */
  const recordOverride = (rowId: string, enabled: boolean) => {
    const overrides = {
      ...(vaultProfile ? vaultProfile.overrides : globalProfile.overrides),
      [rowId]: enabled,
    };
    const next: PluginProfileStore = vaultProfile
      ? {
          ...profileStore,
          vaults: { ...profileStore.vaults, [vaultRoot]: { ...vaultProfile, overrides } },
        }
      : { ...profileStore, global: { ...globalProfile, overrides } };
    applyProfileStore(next);
  };
  const toggleBundle = (scope: "global" | "vault", id: BundleId) => {
    const current =
      scope === "global"
        ? globalProfile
        : (vaultProfile ?? { bundles: resolvedProfile.bundles, overrides: {} });
    // Inherit the effective selection when bundles is null; [] stays explicit.
    const selected = current.bundles ?? resolvedProfile.bundles;
    const bundles = selected.includes(id)
      ? selected.filter((b) => b !== id)
      : [...selected, id];
    const next: PluginProfileStore = {
      ...profileStore,
      [scope === "global" ? "global" : "vaults"]:
        scope === "global"
          ? { ...globalProfile, bundles }
          : { ...profileStore.vaults, [vaultRoot]: { ...current, bundles } },
    };
    applyProfileStore(next);
  };
  const entries = app.plugins.list();
  const undeclaredPermissions = new Set(app.plugins.getUndeclaredPermissionIds?.() ?? []);
  const entryById = new Map(entries.map((e) => [e.plugin.id, e]));
  const builtin = entries.filter((e) => e.source === "builtin");
  const external = entries.filter((e) => e.source === "external");
  const obsidian = entries.filter((e) => e.source === "obsidian");
  const coreQueryText = coreQuery.trim().toLowerCase();
  const coreRows = CORE_PLUGIN_ROWS.filter((row) => {
    if (!coreQueryText) return true;
    return (
      t(row.nameKey).toLowerCase().includes(coreQueryText) ||
      t(row.descKey).toLowerCase().includes(coreQueryText) ||
      (row.noteKey ? t(row.noteKey).toLowerCase().includes(coreQueryText) : false)
    );
  });

  /* compat loader report: failed/skipped plugins never reach the registry,
     so the load report is the only place their failure reason exists */
  const obsidianIssues = obsidianReport.filter(
    (r) => r.status === "failed" || r.status === "skipped",
  );
  const obsidianWarnings = new Map(
    obsidianReport
      .filter((r) => r.minAppWarning !== undefined)
      .map((r) => [r.id, r.minAppWarning as string] as const),
  );

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.pluginManagement")}</h2>

      {/* Issue #261: single core-plugin catalog (merged from the legacy
          CorePluginsSection; `core-plugins` deep links now redirect here). */}
      <h3 className="settings-subheader" data-testid="settings-subheader-core-plugins">
        {t("settings.section.corePlugins")}
      </h3>
      <div className="setting-item settings-plugin-warning-row">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pluginWarnMuted")}</div>
          <div className="setting-desc">{t("settings.pluginWarnMutedDesc")}</div>
        </div>
        <button
          className={`settings-toggle${warningsMuted ? " is-on" : ""}`}
          role="switch"
          aria-checked={warningsMuted}
          aria-label={t("settings.pluginWarnMuted")}
          data-testid="settings-plugin-warnings-muted"
          onClick={() => setPluginWarningsMuted(!warningsMuted)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
      <div className="settings-plugin-reset-row">
        <button
          className="settings-action-btn"
          type="button"
          data-testid="settings-reset-core-plugins"
          onClick={onReset}
        >
          {t("settings.resetCorePlugins")}
        </button>
      </div>
      <div className="core-plugins-search">
        <Icon name="search" size={15} />
        <input
          type="text"
          value={coreQuery}
          placeholder={t("settings.corePluginsSearch")}
          spellCheck={false}
          aria-label={t("settings.corePluginsSearch")}
          data-testid="settings-core-plugins-search"
          onChange={(e) => setCoreQuery(e.target.value)}
        />
      </div>
      <div className="settings-card core-plugin-list" data-testid="settings-core-plugin-list">
        {PLUGIN_BUNDLES.flatMap((bundle) => {
          const groupRows = coreRows.filter((row) =>
            bundle.members.some((member) => member.id === row.id),
          );
          if (groupRows.length === 0) return [];
          return [
            <div
              key={`bundle-${bundle.id}`}
              className="settings-bundle-header"
              data-testid={`settings-bundle-group-${bundle.id}`}
            >
              <div className="settings-bundle-title">{t(bundle.titleKey)}</div>
              <div className="setting-desc">{t(bundle.descKey)}</div>
              <div className="settings-bundle-meta" data-testid={`settings-bundle-requires-${bundle.id}`}>
                {t("settings.bundleMembers", { n: groupRows.length })}
                {bundle.requires.length > 0 &&
                  ` · ${t("settings.bundleRequires", { list: bundle.requires.join(", ") })}`}
              </div>
            </div>,
            ...groupRows.map((row) => {
              const entry = row.pluginId ? entryById.get(row.pluginId) : undefined;
              const enabled = entry ? entry.enabled : row.defaultEnabled;
              // Only rows backed by a registered plugin have a working toggle.
              // Placeholder rows keep a disabled switch rather than a phantom one.
              const wired = !!entry;
              return (
                <div
                  className="core-plugin-row"
                  key={row.id}
                  data-testid={`core-plugin-${row.id}`}
                  title={row.noteKey ? t(row.noteKey) : undefined}
                >
                  <div className="plugin-info">
                    <div className="plugin-name">{t(row.nameKey)}</div>
                    <div className="plugin-desc">{t(row.descKey)}</div>
                    {row.noteKey && (
                      <div className="plugin-desc" data-testid={`core-plugin-note-${row.id}`}>
                        {t(row.noteKey)}
                      </div>
                    )}
                  </div>
                  <div className="core-plugin-actions">
                    <button
                      className="core-plugin-icon-btn"
                      type="button"
                      disabled={!row.settingsSection}
                      aria-label={t("settings.corePluginSettings")}
                      title={t("settings.corePluginSettings")}
                      data-testid={`core-plugin-settings-${row.id}`}
                      onClick={() => {
                        if (row.settingsSection) setSection(resolveSettingsSection(row.settingsSection));
                      }}
                    >
                      <Icon name="settings" size={15} />
                    </button>
                    <button
                      className="core-plugin-icon-btn"
                      type="button"
                      disabled
                      aria-label={t("settings.corePluginAdd")}
                      title={t("settings.corePluginAdd")}
                    >
                      <Icon name="plus" size={15} />
                    </button>
                    <button
                      className={`settings-toggle${enabled ? " is-on" : ""}`}
                      role="switch"
                      aria-checked={enabled}
                      aria-label={t(enabled ? "settings.disablePlugin" : "settings.enablePlugin", {
                        name: t(row.nameKey),
                      })}
                      data-testid={`core-plugin-toggle-${row.id}`}
                      disabled={!wired}
                      aria-disabled={!wired}
                      onClick={() => {
                        const id = row.pluginId;
                        if (!entry || !id) return;
                        if (!entry.enabled) {
                          recordOverride(row.id, true);
                          return;
                        }
                        // Only compiled-in plugins get the dependency warning.
                        if (entry.source !== "builtin" || pluginWarningsMuted.get()) {
                          recordOverride(row.id, false);
                          return;
                        }
                        const impactKey = corePluginRowForBuiltin(id)?.descKey;
                        void confirmAction(
                          t("settings.pluginDisableWarning", {
                            name: getPluginName(entry.plugin),
                            impact: impactKey ? t(impactKey) : t("settings.corePluginGenericImpact"),
                          }),
                          t("settings.pluginDisableWarningTitle"),
                        ).then((ok) => {
                          if (ok) recordOverride(row.id, false);
                        });
                      }}
                    >
                      <span className="settings-toggle-thumb" />
                    </button>
                  </div>
                </div>
              );
            }),
          ];
        })}
      </div>

      <div className="settings-card settings-bundle-panel" data-testid="settings-bundle-panel">
        <div className="setting-name">{t("settings.bundleTemplates")}</div>
        <div className="setting-desc">{t("settings.bundleTemplatesDesc")}</div>
        <div className="settings-bundle-row" data-testid="settings-global-template">
          <span className="settings-bundle-label">{t("settings.bundleGlobalTemplate")}</span>
          {PLUGIN_BUNDLES.map((bundle) => (
            <label key={bundle.id} className="settings-bundle-choice">
              <input
                type="checkbox"
                checked={globalProfile.bundles?.includes(bundle.id) ?? false}
                data-testid={`settings-global-bundle-${bundle.id}`}
                onChange={() => toggleBundle("global", bundle.id)}
              />
              {t(bundle.titleKey)}
            </label>
          ))}
        </div>
        <div className="settings-bundle-row" data-testid="settings-vault-profile">
          <span className="settings-bundle-label">{t("settings.bundleVaultProfile")}</span>
          {PLUGIN_BUNDLES.map((bundle) => (
            <label key={bundle.id} className="settings-bundle-choice">
              <input
                type="checkbox"
                checked={resolvedProfile.bundles.includes(bundle.id)}
                data-testid={`settings-vault-bundle-${bundle.id}`}
                onChange={() => toggleBundle("vault", bundle.id)}
              />
              {t(bundle.titleKey)}
            </label>
          ))}
          {vaultProfile ? (
            <button
              className="settings-action-btn"
              type="button"
              data-testid="settings-vault-clear-profile"
              onClick={() => {
                const vaults = { ...profileStore.vaults };
                delete vaults[vaultRoot];
                applyProfileStore({ ...profileStore, vaults });
              }}
            >
              {t("settings.bundleClearVault")}
            </button>
          ) : (
            <span className="setting-desc" data-testid="settings-vault-inherits-global">
              {t("settings.bundleUseGlobal")}
            </span>
          )}
        </div>
      </div>
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("settings.pluginSafeMode")}</div>
          <div className="setting-desc">{t("settings.pluginSafeModeDesc")}</div>
        </div>
        <button
          className={`settings-toggle${safeMode ? " is-on" : ""}`}
          role="switch"
          aria-checked={safeMode}
          aria-label={t("settings.pluginSafeMode")}
          data-testid="settings-plugin-safe-mode"
          onClick={() => setPluginSafeMode(!safeMode)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      <div className="plugin-group-header">
        <h3 className="plugin-group-title">{t("settings.pluginGroupBuiltin")}</h3>
      </div>
      <PluginList entries={builtin} group="builtin" undeclaredPermissions={undeclaredPermissions} />

      <div className="plugin-group-header">
        <h3 className="plugin-group-title">{t("settings.pluginGroupExternal")}</h3>
        <button
          className="plugin-reload-btn"
          data-testid="settings-reload-plugins"
          title={t("settings.reloadPluginsTitle")}
          onClick={() => void app.commands.execute("app:reload-plugins")}
        >
          {/* lucide refresh-cw (not in the shared icon set) */}
          <svg
            width={13}
            height={13}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
            <path d="M3 21v-5h5" />
          </svg>
          {t("settings.reloadPlugins")}
        </button>
      </div>
      <p className="settings-note plugin-path-hint" data-testid="settings-plugin-path-hint">
        {t("settings.pluginPathHint1")}
        <code>.js</code>
        {t("settings.pluginPathHint2")}
        <code>&lt;vault&gt;/.geode/plugins/</code>
        {t("settings.pluginPathHint3")}
        <code>docs/PLUGINS.adoc</code>
        {t("settings.pluginPathHint4")}
      </p>
      <PluginList entries={external} group="external" undeclaredPermissions={undeclaredPermissions} />
      {pendingExternal.filter((p) => !p.trusted).length > 0 && (
        <div className="plugin-list" data-testid="settings-untrusted-plugins">
          <p className="settings-note">
            This vault contains JavaScript plugins that have NOT been approved.
            They are registered but not executed. Review and trust them explicitly:
          </p>
          {pendingExternal
            .filter((p) => !p.trusted)
            .map((p) => (
              <div className="plugin-item" key={`${p.name}@${p.hash}`}>
                <div>
                  <strong>{p.name}</strong>
                  <div className="plugin-meta">hash {p.hash}</div>
                </div>
                <button
                  className="btn-accent"
                  data-testid={`settings-trust-plugin-${p.name}`}
                  onClick={() => void app.plugins.trustExternalFile(app.vault, p.name)}
                >
                  Trust &amp; enable
                </button>
              </div>
            ))}
        </div>
      )}

      {/* #403 / #405: capability denial audit log + its cap, below the external plugins it records */}
      <PluginDenialLogPanel />

      <div className="plugin-group-header">
        <h3 className="plugin-group-title">{t("settings.pluginGroupObsidian")}</h3>
      </div>
      <p className="settings-note plugin-path-hint" data-testid="settings-obsidian-path-hint">
        {t("settings.obsidianHintPre")}
        <code>&lt;vault&gt;/.obsidian/plugins/</code>
        {t("settings.obsidianHintPost")}
      </p>
      <PluginList entries={obsidian} group="obsidian" warnings={obsidianWarnings} undeclaredPermissions={undeclaredPermissions} />
      {/* R163: per-plugin settings moved OUT of this group into left-nav tabs */}

      {obsidianIssues.length > 0 && (
        <div className="plugin-list plugin-error-list" data-testid="settings-obsidian-errors">
          {obsidianIssues.map((r) => (
            <div
              className="plugin-item plugin-item-error"
              key={r.id}
              data-testid={`obsidian-plugin-error-${r.id}`}
            >
              <div className="plugin-info">
                <div className="plugin-name">
                  {r.id}
                  <span className="plugin-source-badge plugin-source-obsidian">
                    {t("settings.sourceBadgeObsidian")}
                  </span>
                  <span className="plugin-error-status">
                    {r.status === "failed" ? t("settings.pluginFailed") : t("settings.pluginSkipped")}
                  </span>
                </div>
                <div className="plugin-error-reason">{r.detail ?? t("settings.pluginNoDetail")}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Issue #480: compatibility diagnostics (load report + scope-grouped gaps) */}
      <CompatDiagnostics report={obsidianReport} />

      {/* Issue #476: read-only `.obsidian/` config migration checker (no write-back). */}
      <ObsidianConfigCheckCard />
    </section>
  );
}

/** Mounts section.mount(container) while the plugin's tab is selected; unmounts on switch. */
function PluginSettingsBody({ section }: { section: PluginSettingsSection }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(false); // guards double-mount under StrictMode
  useEffect(() => {
    const host = hostRef.current;
    if (!host || mountedRef.current) return;
    mountedRef.current = true;
    try {
      section.mount(host);
    } catch (err) {
      console.error(`[settings] plugin section ${section.id} mount threw`, err);
    }
    return () => {
      mountedRef.current = false;
      try {
        section.unmount();
      } catch (err) {
        console.error(`[settings] plugin section ${section.id} unmount threw`, err);
      }
      host.replaceChildren();
    };
  }, [section]);
  return <div ref={hostRef} className="plugin-settings-body" />;
}

const EMPTY_GROUP_KEY: Record<PluginSource, I18nKey> = {
  builtin: "settings.pluginEmptyBuiltin",
  external: "settings.pluginEmptyExternal",
  obsidian: "settings.pluginEmptyObsidian",
};

function PluginList({
  entries,
  group,
  warnings,
  undeclaredPermissions,
}: {
  entries: ReturnType<PluginManager["list"]>;
  group: PluginSource;
  /** plugin id -> manifest warning (e.g. minAppVersion exceeds apiVersion) */
  warnings?: ReadonlyMap<string, string>;
  /** ids of external plugins loaded without a permissions declaration */
  undeclaredPermissions?: ReadonlySet<string>;
}) {
  const app = useApp();
  const t = useI18n();
  // #403: per-plugin permission panels expand independently; the denial log
  // store drives the revoked badge and denial counters.
  const [expandedPlugins, setExpandedPlugins] = useState<ReadonlySet<string>>(new Set());
  const denials = useStore(pluginDenialLog);
  const toggleExpanded = (id: string) =>
    setExpandedPlugins((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (entries.length === 0) {
    return (
      <div className="settings-empty" data-testid={`settings-plugin-empty-${group}`}>
        {t(EMPTY_GROUP_KEY[group])}
      </div>
    );
  }

  return (
    <div className="plugin-list" data-testid={`settings-plugin-list-${group}`}>
      {entries.map(({ plugin, enabled, source, sandboxed }) => {
        const description = getPluginDescription(plugin);
        const pluginName = getPluginName(plugin);
        // CR-003: only already-trusted external plugins expose permission
        // overrides — showing the panel for an untrusted one would let a
        // revocation create a consent/trust record as a side effect.
        const permissionsAvailable =
          source === "external" && app.plugins.hasPluginConsent?.(plugin.id) === true;
        const permissionsOpen = permissionsAvailable && expandedPlugins.has(plugin.id);
        const revokedCount =
          permissionsAvailable ? app.plugins.getRevokedPermissions(plugin.id).length : 0;
        const denialCount = denials.filter((entry) => entry.pluginId === plugin.id).length;
        return (
        <Fragment key={plugin.id}>
        <div className="plugin-item" data-testid={`plugin-item-${plugin.id}`}>
          <div className="plugin-info">
            <div className="plugin-name">
              {getPluginName(plugin)}
              {plugin.version && <span className="plugin-version">v{plugin.version}</span>}
              <span
                className={`plugin-source-badge plugin-source-${source}`}
                data-testid="plugin-source-badge"
              >
                {t(SOURCE_LABEL_KEY[source])}
              </span>
              {sandboxed && (
                <span
                  className="plugin-source-badge plugin-source-sandbox"
                  data-testid="plugin-sandbox-badge"
                >
                  {t("settings.sandboxRunningBadge")}
                </span>
              )}
            </div>
            {description && <div className="plugin-desc">{description}</div>}
            {warnings?.has(plugin.id) && (
              <div
                className="plugin-warning"
                data-testid={`plugin-minapp-warning-${plugin.id}`}
              >
                {warnings.get(plugin.id)}
              </div>
            )}
            {undeclaredPermissions?.has(plugin.id) && (
              <div
                className="plugin-warning"
                data-testid={`plugin-undeclared-permissions-${plugin.id}`}
              >
                {t("settings.pluginUndeclaredPermissions", { name: getPluginName(plugin) })}
              </div>
            )}
          </div>
          <div className="plugin-actions">
            {/* R166 (B1): uninstall — community (obsidian) plugins only; builtin is
                packaged, external (.geode dev scripts) has no id→file map (deferred) */}
            {(source === "obsidian" || sandboxed) && (
              <button
                className="plugin-uninstall-btn"
                aria-label={t("settings.uninstallPlugin", { name: getPluginName(plugin) })}
                title={t("settings.uninstallPlugin", { name: getPluginName(plugin) })}
                data-testid={`plugin-uninstall-${plugin.id}`}
                onClick={() => {
                  void (async () => {
                    const confirmed = await confirmAction(
                      t("settings.uninstallConfirm", { name: getPluginName(plugin) }),
                      t("settings.uninstallConfirmTitle"),
                    );
                    if (confirmed) await app.plugins.uninstall(plugin.id);
                  })();
                }}
              >
                {/* lucide trash-2 (not in the shared icon set) */}
                <svg
                  width={15}
                  height={15}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 6h18" />
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  <line x1="10" y1="11" x2="10" y2="17" />
                  <line x1="14" y1="11" x2="14" y2="17" />
                </svg>
              </button>
            )}
            {permissionsAvailable && (
              <button
                className="plugin-permissions-expand"
                type="button"
                aria-expanded={permissionsOpen}
                aria-label={t("settings.pluginPermissions")}
                title={t("settings.pluginPermissions")}
                data-testid={`plugin-permissions-toggle-${plugin.id}`}
                onClick={() => toggleExpanded(plugin.id)}
              >
                <Icon name={permissionsOpen ? "chevron-down" : "chevron-right"} size={13} />
                <span>{t("settings.pluginPermissions")}</span>
                {(revokedCount > 0 || denialCount > 0) && (
                  <span
                    className={`plugin-permissions-badge${revokedCount > 0 ? " has-revoked" : ""}`}
                    data-testid={`plugin-permissions-badge-${plugin.id}`}
                  >
                    {revokedCount > 0 ? revokedCount : denialCount}
                  </span>
                )}
              </button>
            )}
            <button
              className={`settings-toggle${enabled ? " is-on" : ""}`}
              role="switch"
              aria-checked={enabled}
              aria-label={t(enabled ? "settings.disablePlugin" : "settings.enablePlugin", {
                name: getPluginName(plugin),
              })}
              data-testid={`plugin-toggle-${plugin.id}`}
              onClick={() => {
                if (enabled) app.plugins.disable(plugin.id);
                else void app.plugins.enable(plugin.id, { userAction: true });
              }}
            >
              <span className="settings-toggle-thumb" />
            </button>
          </div>
        </div>
        {permissionsOpen && (
          <ExternalPluginPermissions pluginId={plugin.id} pluginName={pluginName} />
        )}
        </Fragment>
        );
      })}
    </div>
  );
}

/* ---------------- Hotkeys ---------------- */

/* R251: Obsidian's hotkeys page prefixes each plugin command's name with its SOURCE
   ("书签: 收藏当前搜索"); core app/editor/workspace/file-explorer commands have no prefix.
   Geode has no Command.source, so derive it from the id prefix. The list stays FLAT — this is a
   name prefix, NOT a collapsible group section (verify-first: Obsidian's hotkeys page is flat).
   Note: a few core-plugin commands Geode registers under editor:/app: (e.g. note composer) stay
   unprefixed — prefixing only the cleanly-sourced ids avoids mislabelling. */
const CMD_SOURCE_KEYS: Record<string, I18nKey> = {
  bookmarks: "cmdSource.bookmarks",
  "daily-note": "cmdSource.dailyNotes",
  backlink: "cmdSource.backlinks",
  "unique-note": "cmdSource.uniqueNotes",
  slides: "cmdSource.slides",
  "random-note": "cmdSource.randomNote",
  outline: "cmdSource.outline",
  "outgoing-links": "cmdSource.outgoingLinks",
  graph: "cmdSource.graph",
};

function HotkeysSection() {
  const app = useApp();
  const t = useI18n();
  useStore(app.commands.revision); // re-render on (un)register and override changes
  const [filter, setFilter] = useState("");
  // R145: Obsidian's "filter icon" — show only commands with an assigned hotkey.
  // Per-mount session state (resets on reopen), like the text filter above it.
  const [assignedOnly, setAssignedOnly] = useState(false);
  const [capturingId, setCapturingId] = useState<string | null>(null);

  // R251: source-prefixed display name ("书签: 收藏当前搜索"), also used for the filter so a user
  // can search by source label, and for the conflict list / reset aria-label. Core app/editor/
  // workspace/file-explorer commands (not in CMD_SOURCE_KEYS) get no prefix.
  const cmdLabel = (cmd: Command) => {
    const name = getCommandName(cmd);
    const colon = cmd.id.indexOf(":");
    const key = colon > 0 ? CMD_SOURCE_KEYS[cmd.id.slice(0, colon)] : undefined;
    if (!key) return name;
    const label = t(key);
    // Idempotent: a few commands already bake the source into their own registered name (e.g.
    // "Backlinks: …", ZH "反向链接：…" with a fullwidth colon, from R211/R212/R219 for the command
    // palette) — don't prepend a second copy (the e2e covers backlink:/outline:/outgoing-links:).
    return name.startsWith(`${label}:`) || name.startsWith(`${label}：`) ? name : `${label}: ${name}`;
  };

  const q = filter.trim().toLowerCase();
  const commands = app.commands.list();
  const rows = commands.filter(
    (cmd) =>
      (!q ||
        cmdLabel(cmd).toLowerCase().includes(q) ||
        cmd.id.toLowerCase().includes(q)) &&
      (!assignedOnly || app.commands.getEffectiveHotkey(cmd.id) !== null),
  );

  /* CAPTURE mode: a window-level capture-phase listener grabs the next keydown
     before the global hotkey handler and the modal's Escape-to-close (both
     bubble-phase on window) can react to it. */
  useEffect(() => {
    if (capturingId === null) return;
    const id = capturingId;
    const onKeydown = (e: KeyboardEvent) => {
      // a captured chord must never trigger commands or close the settings modal
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        setCapturingId(null); // cancel — keep the current binding
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        app.commands.setHotkeyOverride(id, null); // explicitly unbound
        setCapturingId(null);
        return;
      }
      // hotkeyFromEvent (core) rejects chords that must not bind — modifier-only,
      // Meta combos, bare printable keys (they would swallow normal typing),
      // a literal "+" — by returning null: keep waiting for a real chord. It
      // also normalizes shifted punctuation to the physical base character so
      // the candidate compares equal to default bindings ("Ctrl+Shift+\").
      const candidate = hotkeyFromEvent(e);
      if (candidate === null) return;
      app.commands.setHotkeyOverride(id, candidate);
      setCapturingId(null);
    };
    window.addEventListener("keydown", onKeydown, true);
    return () => window.removeEventListener("keydown", onKeydown, true);
  }, [app, capturingId]);

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.hotkeys")}</h2>
      <div className="settings-card hotkeys-search-card">
        <div className="hotkeys-search-meta">
          <div className="setting-name">{t("settings.hotkeysSearchTitle")}</div>
          <div className="setting-desc">{t("settings.hotkeysCount", { count: commands.length })}</div>
        </div>
        <div className="hotkeys-search-controls">
          <button
            className={"hotkeys-filter-toggle" + (assignedOnly ? " is-active" : "")}
            onClick={() => setAssignedOnly((v) => !v)}
            aria-pressed={assignedOnly}
            aria-label={t("settings.hotkeysAssignedOnly")}
            title={t("settings.hotkeysAssignedOnly")}
            data-testid="settings-hotkeys-assigned-toggle"
          >
            <Icon name="filter" size={15} />
          </button>
          <label className="hotkeys-search-box">
            <Icon name="search" size={15} />
            <input
              className="hotkeys-filter"
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t("settings.hotkeysFilter")}
              spellCheck={false}
              aria-label={t("settings.hotkeysFilter")}
              data-testid="settings-hotkeys-filter"
            />
          </label>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="settings-empty" data-testid="settings-hotkeys-empty">
          {t("settings.hotkeysEmpty")}
        </div>
      ) : (
        <div className="hotkey-list">
          {rows.map((cmd) => {
            const effective = app.commands.getEffectiveHotkey(cmd.id);
            const capturing = capturingId === cmd.id;
            /* re-derived every render: after a conflicting save BOTH rows show the badge */
            const conflicts =
              effective !== null ? app.commands.findHotkeyConflicts(effective, cmd.id) : [];
            return (
              <div className="hotkey-row" key={cmd.id} data-testid={`hotkey-row-${cmd.id}`}>
                <div className="hotkey-info">
                  <div className="hotkey-name">{cmdLabel(cmd)}</div>
                  {conflicts.length > 0 && (
                    <div className="hotkey-conflict" data-testid={`hotkey-conflict-${cmd.id}`}>
                      {t("settings.hotkeyConflict", {
                        names: conflicts.map((c) => `"${cmdLabel(c)}"`).join(", "),
                      })}
                    </div>
                  )}
                </div>
                <div className="hotkey-controls">
                  {capturing ? (
                    <span className="hotkey-chip is-capturing">{t("settings.hotkeyCapture")}</span>
                  ) : effective !== null ? (
                    <span className={`hotkey-chip${conflicts.length > 0 ? " has-conflict" : ""}`}>
                      {formatHotkey(effective)}
                    </span>
                  ) : (
                    <span className="hotkey-chip is-empty">{t("settings.hotkeyNotSet")}</span>
                  )}
                  {!capturing && app.commands.hasHotkeyOverride(cmd.id) && (
                    <button
                      className="hotkey-reset"
                      title={t("settings.hotkeyResetTitle")}
                      aria-label={t("settings.hotkeyResetAria", { name: cmdLabel(cmd) })}
                      data-testid={`hotkey-reset-${cmd.id}`}
                      onClick={() => app.commands.clearHotkeyOverride(cmd.id)}
                    >
                      <Icon name="corner-up-left" size={12} />
                    </button>
                  )}
                  <button
                    className={`hotkey-edit${capturing ? " is-capturing" : ""}`}
                    data-testid={`hotkey-edit-${cmd.id}`}
                    onClick={() => setCapturingId(capturing ? null : cmd.id)}
                  >
                    {capturing ? t("settings.cancel") : t("settings.customize")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ---------------- Command palette ---------------- */

/** Faithful to Obsidian's "Settings → Command palette": pin commands (shown at the top of the
 *  palette on an empty query) via a "Select a command" picker, and unpin them from a list. Pure
 *  per-vault localStorage UI (R142) — no vault writes. */
function CommandPaletteSection() {
  const app = useApp();
  const t = useI18n();
  useStore(app.commands.revision); // re-render on (un)register so the picker stays current
  const vault = app.vault.vaultName;
  const [pins, setPins] = useState<string[]>(() => loadPinnedCommands(vault));
  const [addQuery, setAddQuery] = useState("");

  const writePins = (next: string[]) => {
    setPins(next);
    setPinnedCommands(vault, next);
  };
  const pin = (id: string) => {
    if (!pins.includes(id)) writePins([...pins, id]);
    setAddQuery("");
  };
  const unpin = (id: string) => writePins(pins.filter((p) => p !== id));

  const pinnedSet = new Set(pins);
  /* pinned rows in pin order, resolving each id to its live command (skip unregistered ids) */
  const pinnedRows = pins
    .map((id) => app.commands.list().find((cmd) => cmd.id === id))
    .filter((cmd): cmd is NonNullable<typeof cmd> => cmd !== undefined);

  /* picker: unpinned commands matching the query (substring, capped) — only while typing */
  const q = addQuery.trim().toLowerCase();
  const candidates = q
    ? app.commands
        .list()
        .filter(
          (cmd) =>
            !pinnedSet.has(cmd.id) &&
            (getCommandName(cmd).toLowerCase().includes(q) || cmd.id.toLowerCase().includes(q)),
        )
        .slice(0, 50)
    : [];

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.commandPalette")}</h2>
      <p className="settings-note">{t("settings.cmdPalette.note")}</p>

      <div className="cmdpalette-add">
        <label className="cmdpalette-add-label">{t("settings.cmdPalette.newPinned")}</label>
        <input
          className="cmdpalette-add-input"
          type="text"
          value={addQuery}
          onChange={(e) => setAddQuery(e.target.value)}
          placeholder={t("settings.cmdPalette.selectCommand")}
          spellCheck={false}
          aria-label={t("settings.cmdPalette.selectCommand")}
          data-testid="cmdpalette-add-input"
        />
        {q && (
          <div className="cmdpalette-add-list" role="listbox">
            {candidates.length === 0 ? (
              <div className="cmdpalette-add-empty">{t("settings.cmdPalette.noMatch")}</div>
            ) : (
              candidates.map((cmd) => (
                <button
                  key={cmd.id}
                  className="cmdpalette-add-item"
                  role="option"
                  data-id={cmd.id}
                  data-testid="cmdpalette-add-item"
                  onClick={() => pin(cmd.id)}
                >
                  {getCommandName(cmd)}
                </button>
              ))
            )}
          </div>
        )}
      </div>

      <h3 className="cmdpalette-pinned-heading">{t("settings.cmdPalette.pinnedHeading")}</h3>
      {pinnedRows.length === 0 ? (
        <div className="settings-empty" data-testid="cmdpalette-pinned-empty">
          {t("settings.cmdPalette.empty")}
        </div>
      ) : (
        <div className="cmdpalette-pinned-list">
          {pinnedRows.map((cmd) => (
            <div
              className="cmdpalette-pinned-row"
              key={cmd.id}
              data-testid={`cmdpalette-pinned-row-${cmd.id}`}
            >
              <span className="cmdpalette-pinned-name">{getCommandName(cmd)}</span>
              <button
                className="cmdpalette-unpin"
                title={t("settings.cmdPalette.unpin")}
                aria-label={t("settings.cmdPalette.unpin")}
                data-testid={`cmdpalette-unpin-${cmd.id}`}
                onClick={() => unpin(cmd.id)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      <CommandChainManager />
    </section>
  );
}

