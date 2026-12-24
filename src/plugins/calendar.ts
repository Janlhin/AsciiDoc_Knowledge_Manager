import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";

/**
 * Issue #70 — Calendar as a real built-in plugin.
 *
 * The CalendarPanel remains shell-hosted and contributes no standalone command
 * (the right-sidebar tab is the only entry point, same as before). The plugin
 * owns its enable/disable toggle and the right-panel availability gating, so
 * disabling it hides the calendar tab and degrades the persisted panel via the
 * resolver.
 */
export const calendarPlugin: GeodePlugin = {
  id: "calendar",
  name: () => t("settings.corePlugin.calendar"),
  description: () => t("settings.corePlugin.calendarDesc"),
  version: "1.0.0",

  onload() {
    // No command to register: the panel is reached through its sidebar tab.
  },
};
