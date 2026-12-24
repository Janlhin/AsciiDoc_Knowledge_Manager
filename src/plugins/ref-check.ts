import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerRefCheckCommands } from "@features/refcheck/refCheckCommands";

/**
 * Issue #70 — reference-check as a real builtin plugin.
 *
 * The RefCheckView remains shell-hosted; the plugin owns the
 * `tools:reference-check` command (singleton check report tab + vault scan).
 * onload receives the PluginManager AppHandle, whose `commands.register` Proxy
 * tracks the disposer, so disable() unregisters the command and re-enable()
 * cannot duplicate it.
 */
export const refCheckPlugin: GeodePlugin = {
  id: "ref-check",
  name: () => t("settings.corePlugin.refCheck"),
  description: () => t("settings.corePlugin.refCheckDesc"),
  version: "1.0.0",

  onload(app) {
    registerRefCheckCommands(app);
  },
};
