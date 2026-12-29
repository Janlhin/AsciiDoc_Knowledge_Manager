import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerSyntaxGuideCommands } from "@features/syntaxGuide/syntaxGuideCommands";

/**
 * Issue #265 — built-in syntax reference panel as a #70 plugin.
 *
 * The SyntaxGuidePanel stays shell-hosted; the plugin owns `app:show-syntax-guide`
 * and can be disabled in Settings → Core plugins (which hides its ribbon/tab
 * entry and degrades a persisted panel id via rightPanelRegistry).
 */
export const syntaxGuidePlugin: GeodePlugin = {
  id: "syntax-guide",
  name: () => t("settings.corePlugin.syntaxGuide"),
  description: () => t("settings.corePlugin.syntaxGuideDesc"),
  version: "1.0.0",

  onload(app) {
    registerSyntaxGuideCommands(app);
  },
};
