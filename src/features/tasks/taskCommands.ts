/**
 * Issue #381 — the vault-wide task panel owns its command contribution.
 * Shell-owned (no plugin gate): the tasks right panel is always available.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type TasksApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerTaskCommands(app: TasksApp): Array<() => void> {
  const { workspace, commands } = app;
  return [
    commands.register({
      id: "app:show-vault-tasks",
      name: () => t("cmd.showVaultTasks"),
      callback: () => workspace.setRightPanel("tasks"),
    }),
  ];
}
