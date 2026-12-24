/**
 * Issue #70 — Footnotes owns its command contribution.
 *
 * `app:show-footnotes` keeps its id; only the owner moved from App.tsx's shared
 * core-command effect into this registrar, called by the `footnotes` builtin
 * plugin. The FootnotesPanel remains shell-hosted.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type FootnotesApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerFootnotesCommands(app: FootnotesApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-footnotes",
      name: () => t("cmd.showFootnotes"),
      callback: () => app.workspace.setRightPanel("footnotes"),
    }),
  ];
}
