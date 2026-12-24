import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerDocAuditCommands } from "@features/docaudit/docAuditCommands";

/**
 * Issue #70 — doc-audit as a real builtin plugin.
 *
 * The DocAuditView remains shell-hosted; the plugin owns the `tools:doc-audit`
 * command (singleton report tab + vault scan). onload receives the
 * PluginManager AppHandle, whose `commands.register` Proxy tracks the disposer,
 * so disable() unregisters the command and re-enable() cannot duplicate it.
 */
export const docAuditPlugin: GeodePlugin = {
  id: "doc-audit",
  name: () => t("settings.corePlugin.docAudit"),
  description: () => t("settings.corePlugin.docAuditDesc"),
  version: "1.0.0",

  onload(app) {
    registerDocAuditCommands(app);
  },
};
