/**
 * Issue #70 — Backlinks owns its command contributions.
 *
 * `app:show-backlinks` (right-sidebar pane) and `backlink:open-backlinks`
 * (main-area singleton tab) keep their ids; only the owner moved from App.tsx's
 * shared core-command effect into this registrar, called by the `backlinks`
 * builtin plugin. The panel stays shell-hosted.
 *
 * Note: `backlink:toggle-backlinks-in-document` deliberately stays shell-owned:
 * it flips the `showBacklinksInDocument` appearance store (rendered by the
 * editor's BacklinksInDocument pane), not the right-sidebar backlinks feature.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type BacklinksApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerBacklinksCommands(app: BacklinksApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-backlinks",
      name: () => t("cmd.showBacklinks"),
      callback: () => app.workspace.setRightPanel("backlinks"),
    }),
    app.commands.register({
      id: "backlink:open-backlinks",
      name: () => t("cmd.openBacklinks"),
      callback: () => app.workspace.openBacklinks(),
    }),
  ];
}
