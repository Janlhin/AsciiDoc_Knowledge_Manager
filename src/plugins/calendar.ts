import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerCalendarCommands } from "@features/calendar/calendarCommands";

/**
 * Issue #70 — Calendar as a real built-in plugin.
 *
 * The CalendarPanel remains shell-hosted; the plugin owns the `app:show-calendar`
 * command (open the right-sidebar pane). The AppHandle Proxy tracks the command
 * disposer, so disable() unregisters it and re-enable() cannot duplicate an id.
 */
export const calendarPlugin: GeodePlugin = {
  id: "calendar",
  name: () => t("settings.corePlugin.calendar"),
  description: () => t("settings.corePlugin.calendarDesc"),
  version: "1.0.0",

  onload(app) {
    registerCalendarCommands(app);
  },
};
