/**
 * Issue #70 — workspaces owns its command contribution.
 *
 * `workspace:manage` keeps its id and name (no default hotkey, same as Obsidian's
 * core Workspaces plugin). Only the owner moved from App.tsx's shared core-command
 * effect into this registrar, which the `workspaces` builtin plugin calls from
 * onload(). The WorkspacesModal stays shell-hosted; the plugin lifecycle gates
 * the toggle and closes an open modal on disable.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type WorkspacesApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerWorkspacesCommands(app: WorkspacesApp): Array<() => void> {
  return [
    app.commands.register({
      id: "workspace:manage",
      name: () => t("cmd.manageWorkspaces"),
      callback: () => app.workspace.openModal("workspaces"),
    }),
  ];
}
