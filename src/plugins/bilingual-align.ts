import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerBilingualAlignCommands } from "@features/bilingualalign/bilingualAlignCommands";

/**
 * Issue #70 — bilingual-align as a real builtin plugin.
 *
 * The BilingualAlignView remains shell-hosted; the plugin owns the
 * `tools:bilingual-align` command (singleton alignment report tab + vault
 * scan). onload receives the PluginManager AppHandle, whose `commands.register`
 * Proxy tracks the disposer, so disable() unregisters the command and
 * re-enable() cannot duplicate it.
 */
export const bilingualAlignPlugin: GeodePlugin = {
  id: "bilingual-align",
  name: () => t("settings.corePlugin.bilingualAlign"),
  description: () => t("settings.corePlugin.bilingualAlignDesc"),
  version: "1.0.0",

  onload(app) {
    registerBilingualAlignCommands(app);
  },
};
