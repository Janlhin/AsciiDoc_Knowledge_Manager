/**
 * Issue #70 — Calendar owns its command contribution.
 *
 * `app:show-calendar` opens the right-sidebar calendar pane; the command stays
 * registered only while the calendar plugin is enabled (the PluginManager
 * AppHandle's `commands.register` Proxy tracks the disposer, so disable()
 * unregisters it and re-enable() cannot duplicate the id). The CalendarPanel
 * remains shell-hosted.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type CalendarApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerCalendarCommands(app: CalendarApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-calendar",
      name: () => t("cmd.showCalendar"),
      callback: () => app.workspace.setRightPanel("calendar"),
    }),
  ];
}
