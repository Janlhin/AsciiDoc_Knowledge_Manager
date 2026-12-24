import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerOutgoingLinksCommands } from "@features/outgoinglinks/outgoingLinksCommands";

/**
 * Issue #70 — Outgoing links as a real built-in plugin.
 *
 * The OutgoingLinksPanel remains shell-hosted; the plugin owns its two commands
 * (right-sidebar pane + main-area singleton tab). onload receives the
 * PluginManager AppHandle, whose `commands.register` Proxy tracks the disposer,
 * so disable() unregisters both commands and re-enable() cannot duplicate them.
 */
export const outgoingLinksPlugin: GeodePlugin = {
  id: "outgoing-links",
  name: () => t("cmdSource.outgoingLinks"),
  description: () => t("settings.corePlugin.outgoingLinksDesc"),
  version: "1.0.0",

  onload(app) {
    registerOutgoingLinksCommands(app);
  },
};
