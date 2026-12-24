/**
 * Issue #70 — Outline owns its command contributions.
 *
 * `app:show-outline` (right-sidebar pane) and `outline:open-outline` (main-area
 * singleton tab) keep their ids; only the owner moved from App.tsx's shared
 * core-command effect into this registrar, called by the `outline` builtin plugin.
 * The panel stays shell-hosted.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type OutlineApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerOutlineCommands(app: OutlineApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-outline",
      name: () => t("cmd.showOutline"),
      callback: () => app.workspace.setRightPanel("outline"),
    }),
    app.commands.register({
      id: "outline:open-outline",
      name: () => t("cmd.openOutline"),
      callback: () => app.workspace.openOutline(),
    }),
  ];
}
