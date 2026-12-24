import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerBacklinksCommands } from "@features/backlinks/backlinksCommands";

/**
 * Issue #70 — Backlinks as a real built-in plugin.
 *
 * The BacklinksPanel remains shell-hosted; the plugin owns its two commands
 * (right-sidebar pane + main-area singleton tab). onload receives the
 * PluginManager AppHandle, whose `commands.register` Proxy tracks the disposer,
 * so disable() unregisters both commands and re-enable() cannot duplicate them.
 * The backlink-count status-bar item is the separate `backlink-count` plugin.
 */
export const backlinksPlugin: GeodePlugin = {
  id: "backlinks",
  name: () => t("cmdSource.backlinks"),
  description: () => t("settings.corePlugin.backlinksDesc"),
  version: "1.0.0",

  onload(app) {
    registerBacklinksCommands(app);
  },
};
