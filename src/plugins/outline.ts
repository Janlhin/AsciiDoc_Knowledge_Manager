import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerOutlineCommands } from "@features/outline/outlineCommands";

/**
 * Issue #70 — Outline as a real built-in plugin.
 *
 * The OutlinePanel remains shell-hosted; the plugin owns its two commands
 * (right-sidebar pane + main-area singleton tab). onload receives the
 * PluginManager AppHandle, whose `commands.register` Proxy tracks the disposer,
 * so disable() unregisters both commands and re-enable() cannot duplicate them.
 */
export const outlinePlugin: GeodePlugin = {
  id: "outline",
  name: () => t("cmdSource.outline"),
  description: () => t("settings.corePlugin.outlineDesc"),
  version: "1.0.0",

  onload(app) {
    registerOutlineCommands(app);
  },
};
