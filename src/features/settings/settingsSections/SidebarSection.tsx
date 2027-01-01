/** Dedicated sidebar settings section (issue #312/#313). */
import { useApp } from "@app/AppContext";
import { rightPanelPluginIds, selectableRightPanels } from "@app/rightPanelRegistry";
import { useI18n, type I18nKey } from "@core/i18n";
import { confirmAction } from "@core/confirm";
import { getPluginName, type PluginManager } from "@core/plugins";
import { pluginWarningsMuted } from "@core/pluginWarnings";
import { recentFilesWindowDays, setRecentFilesWindowDays } from "@core/recentFiles";
import { useStore } from "@core/store";
import {
  RECENT_FILES_WINDOW_DAYS_RANGE,
  recentFilesWindowDays,
  setRecentFilesWindowDays,
  rightPanelAutoFollowActiveFile,
  setRightPanelAutoFollowActiveFile,
} from "@core/issue388Settings";
import { CORE_PLUGIN_ROWS, corePluginRowForBuiltin, type CorePluginRowDef } from "../corePluginRows";

export { SidebarSection };

export function toggleCorePluginEntry(
  app: ReturnType<typeof useApp>,
  entry: ReturnType<PluginManager["list"]>[number],
  t: ReturnType<typeof useI18n>,
  warningsMuted: boolean,
): void {
  const id = entry.plugin.id;
  if (!entry.enabled) {
    void app.plugins.enable(id, { userAction: true });
    return;
  }
  // Issue #71: only compiled-in plugins get the dependency warning.
  if (entry.source !== "builtin" || warningsMuted) {
    app.plugins.disable(id);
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
    if (ok) app.plugins.disable(id);
  });
}

const RIGHT_PANEL_LABEL_KEY: Readonly<Record<string, I18nKey>> = {
  backlinks: "app.tabBacklinks",
  outgoinglinks: "app.tabOutgoingLinks",
  footnotes: "app.tabFootnotes",
  outline: "app.tabOutline",
  allproperties: "app.tabAllProperties",
  fileproperties: "app.tabFileProperties",
  tags: "app.tabTags",
  ai: "app.tabAi",
  "syntax-guide": "app.tabSyntaxGuide",
  tts: "app.tabTts",
  recent: "app.tabRecentFiles",
};

/** One row per owning plugin in the consolidated panel list. */
const RIGHT_PANEL_PLUGIN_LABEL_KEY: Readonly<Record<string, I18nKey>> = {
  backlinks: "app.tabBacklinks",
  "outgoing-links": "app.tabOutgoingLinks",
  footnotes: "app.tabFootnotes",
  outline: "app.tabOutline",
  properties: "settings.corePlugin.properties",
  tags: "app.tabTags",
  ai: "app.tabAi",
  "syntax-guide": "app.tabSyntaxGuide",
  "reader-tts": "app.tabTts",
};

/** Dedicated sidebar section: master show/hide toggle, default panel picker
 *  and a consolidated list of right-sidebar panel switches. The panel list is
 *  derived from the shell's right-panel registry + CORE_PLUGIN_ROWS; its
 *  toggles call the same handler as the plugin management page. */
function SidebarSection() {
  const app = useApp();
  const t = useI18n();
  useStore(app.plugins.revision);
  const ws = useStore(app.workspace.state);
  const warningsMuted = useStore(pluginWarningsMuted);
  const windowDays = useStore(recentFilesWindowDays);
  const recentDays = useStore(recentFilesWindowDays);
  const autoFollow = useStore(rightPanelAutoFollowActiveFile);
  const entryById = new Map(app.plugins.list().map((e) => [e.plugin.id, e]));
  const isEnabled = (id: string) => app.plugins.isEnabled(id);
  const selectable = selectableRightPanels(isEnabled);
  const panelRows: Array<{ pluginId: string; row: CorePluginRowDef }> = [];
  for (const pluginId of rightPanelPluginIds()) {
    const row = CORE_PLUGIN_ROWS.find((r) => r.pluginId === pluginId);
    if (row !== undefined) panelRows.push({ pluginId, row });
  }

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.sidebar")}</h2>
      <h3 className="settings-subheader" data-testid="settings-subheader-sidebar">
        {t("settings.section.sidebar")}
      </h3>
      <div className="settings-card">
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.showRightSidebar")}</div>
            <div className="setting-desc">{t("settings.showRightSidebarDesc")}</div>
          </div>
          <button
            className={`settings-toggle${ws.rightSidebarOpen ? " is-on" : ""}`}
            role="switch"
            aria-checked={ws.rightSidebarOpen}
            aria-label={t("settings.showRightSidebar")}
            data-testid="settings-right-sidebar-toggle"
            onClick={() => app.workspace.toggleRightSidebar()}
          >
            <span className="settings-toggle-thumb" />
          </button>
        </div>

        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.defaultRightPanel")}</div>
            <div className="setting-desc">{t("settings.defaultRightPanelDesc")}</div>
          </div>
          <select
            className="settings-select"
            value={selectable.includes(ws.rightPanel) ? ws.rightPanel : (selectable[0] ?? "")}
            aria-label={t("settings.defaultRightPanel")}
            data-testid="settings-default-right-panel"
            onChange={(e) =>
              app.workspace.state.update((s) => ({ ...s, rightPanel: e.target.value as typeof s.rightPanel }))
            }
          >
            {selectable.map((id) => (
              <option key={id} value={id}>
                {t(RIGHT_PANEL_LABEL_KEY[id] ?? "settings.section.sidebar")}
              </option>
            ))}
          </select>
        </div>

        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t("settings.recentFilesWindowDays")}</div>
            <div className="setting-desc">{t("settings.recentFilesWindowDaysDesc")}</div>
          </div>
          <input
            className="settings-text-input"
            type="number"
            min={0}
            step={1}
            value={windowDays}
            aria-label={t("settings.recentFilesWindowDays")}
            data-testid="settings-recent-files-window-days"
            onChange={(e) => {
              const n = Number.parseInt(e.target.value, 10);
              setRecentFilesWindowDays(Number.isFinite(n) ? n : 0);
            }}
          />
        </div>
        {/* #388: recent-files window + right-panel auto-follow */}
            min={RECENT_FILES_WINDOW_DAYS_RANGE.min}
            max={RECENT_FILES_WINDOW_DAYS_RANGE.max}
            value={recentDays}
              if (Number.isFinite(n)) setRecentFilesWindowDays(n);
            <div className="setting-name">{t("settings.rightPanelAutoFollowActiveFile")}</div>
            <div className="setting-desc">{t("settings.rightPanelAutoFollowActiveFileDesc")}</div>
          <button
            className={`settings-toggle${autoFollow ? " is-on" : ""}`}
            role="switch"
            aria-checked={autoFollow}
            aria-label={t("settings.rightPanelAutoFollowActiveFile")}
            data-testid="settings-right-panel-auto-follow"
            onClick={() => setRightPanelAutoFollowActiveFile(!autoFollow)}
          >
            <span className="settings-toggle-thumb" />
          </button>
      </div>

      <h3 className="settings-subheader" data-testid="settings-subheader-right-panels">
        {t("settings.rightPanels")}
      </h3>
      <div className="settings-card" data-testid="settings-sidebar-panel-list">
        <p className="settings-note">{t("settings.rightPanelsDesc")}</p>
        {panelRows.map(({ pluginId, row }) => {
          const entry = entryById.get(pluginId);
          const enabled = entry ? entry.enabled : row.defaultEnabled;
          const label = t(RIGHT_PANEL_PLUGIN_LABEL_KEY[pluginId] ?? row.nameKey);
          return (
            <div
              className="core-plugin-row"
              key={pluginId}
              data-testid={`sidebar-panel-row-${pluginId}`}
            >
              <div className="plugin-info">
                <div className="plugin-name">{label}</div>
                <div className="plugin-desc">{t(row.descKey)}</div>
              </div>
              <button
                className={`settings-toggle${enabled ? " is-on" : ""}`}
                role="switch"
                aria-checked={enabled}
                aria-label={t(enabled ? "settings.disablePlugin" : "settings.enablePlugin", {
                  name: label,
                })}
                data-testid={`sidebar-panel-toggle-${pluginId}`}
                disabled={!entry}
                onClick={() => {
                  if (entry) toggleCorePluginEntry(app, entry, t, warningsMuted);
                }}
              >
                <span className="settings-toggle-thumb" />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

  tasks: "app.tabTasks",
