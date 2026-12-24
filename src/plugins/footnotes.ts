import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerFootnotesCommands } from "@features/footnotes/footnotesCommands";

/**
 * Issue #70 — Footnotes as a real built-in plugin.
 *
 * The FootnotesPanel remains shell-hosted; the plugin owns its command. onload
 * receives the PluginManager AppHandle, whose `commands.register` Proxy tracks
 * the disposer, so disable() unregisters the command and re-enable() cannot
 * duplicate it.
 */
export const footnotesPlugin: GeodePlugin = {
  id: "footnotes",
  name: () => t("settings.corePlugin.footnotes"),
  description: () => t("settings.corePlugin.footnotesDesc"),
  version: "1.0.0",

  onload(app) {
    registerFootnotesCommands(app);
  },
};
