import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerExportCommands } from "@features/export/exportCommands";

/**
 * Issue #70 — note export (standalone HTML / print-to-PDF) as a real builtin
 * plugin.
 *
 * There is no tab view: the plugin owns only the `app:export-html` and
 * `app:export-pdf` commands. The pure render/export/print functions stay in
 * `src/features/export/export.ts`. onload receives the PluginManager AppHandle,
 * whose `commands.register` Proxy tracks the disposers, so disable() unregisters
 * both commands and re-enable() cannot duplicate an id.
 */
export const exportPlugin: GeodePlugin = {
  id: "export",
  name: () => t("settings.corePlugin.export"),
  description: () => t("settings.corePlugin.exportDesc"),
  version: "1.0.0",

  onload(app) {
    registerExportCommands(app);
  },
};
