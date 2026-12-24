/**
 * Issue #70 — Outgoing links owns its command contributions.
 *
 * `app:show-outgoing-links` (right-sidebar pane) and
 * `outgoing-links:open-outgoing-links` (main-area singleton tab) keep their ids;
 * only the owner moved from App.tsx's shared core-command effect into this
 * registrar, called by the `outgoing-links` builtin plugin. The panel stays
 * shell-hosted.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type OutgoingLinksApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerOutgoingLinksCommands(
  app: OutgoingLinksApp,
): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-outgoing-links",
      name: () => t("cmd.showOutgoingLinks"),
      callback: () => app.workspace.setRightPanel("outgoinglinks"),
    }),
    app.commands.register({
      id: "outgoing-links:open-outgoing-links",
      name: () => t("cmd.openOutgoingLinks"),
      callback: () => app.workspace.openOutgoingLinks(),
    }),
  ];
}
