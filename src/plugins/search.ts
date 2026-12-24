import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerSearchCommands } from "@features/search/searchCommands";

/**
 * Issue #70 — the global search panel as a real builtin plugin.
 *
 * The SearchPanel stays shell-hosted (the App gates rendering on
 * `plugins.isEnabled("search")`, with the left-panel fallback handled by
 * `resolveLeftPanel`). This plugin owns the search command set: onload
 * registers it through the PluginManager AppHandle, whose `commands.register`
 * Proxy tracks every disposer, so disable() unregisters the command and a
 * repeated enable() cannot duplicate an id.
 *
 * There is no legacy localStorage enable flag to migrate: the pre-#70 row was a
 * non-operable fake switch with no persisted preference.
 */
export const searchPlugin: GeodePlugin = {
  id: "search",
  name: () => t("settings.corePlugin.search"),
  description: () => t("settings.corePlugin.searchDesc"),
  version: "1.0.0",

  onload(app) {
    registerSearchCommands(app);
  },
};
