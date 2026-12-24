import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerExplorerCommands } from "@features/explorer/explorerCommands";

/**
 * Issue #70 — file-explorer as a real builtin plugin.
 *
 * The Explorer panel stays shell-hosted (the App gates rendering on
 * `plugins.isEnabled("file-explorer")`, with the left-panel fallback handled
 * by `resolveLeftPanel`). This plugin owns the explorer command set: onload
 * registers it through the PluginManager AppHandle, whose `commands.register`
 * Proxy tracks every disposer, so disable() unregisters the commands and a
 * repeated enable() cannot duplicate an id.
 *
 * There is no legacy localStorage enable flag to migrate: the pre-#70 row was a
 * non-operable fake switch with no persisted preference.
 */
export const fileExplorerPlugin: GeodePlugin = {
  id: "file-explorer",
  name: () => t("settings.corePlugin.fileExplorer"),
  description: () => t("settings.corePlugin.fileExplorerDesc"),
  version: "1.0.0",

  onload(app) {
    registerExplorerCommands(app);
  },
};
