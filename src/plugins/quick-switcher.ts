import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerQuickSwitcherCommands } from "@features/palette/quickSwitcherCommands";

/**
 * Issue #70 — third batch: the quick switcher contributes its own command.
 *
 * The id/hotkey are unchanged. onload gets the PluginManager AppHandle; its
 * commands.register Proxy tracks the disposer, so disable() unregisters the
 * command and re-enable() cannot duplicate it. The switcher modal remains
 * shell-hosted; note-merge's `editor:merge-file` may still open it.
 */
export const quickSwitcherPlugin: GeodePlugin = {
  id: "quick-switcher",
  name: () => t("settings.section.quickSwitcher"),
  description: () => t("settings.corePlugin.quickSwitcherDesc"),
  version: "1.0.0",

  onload(app) {
    registerQuickSwitcherCommands(app);
  },
};
