/**
 * Issue #70 — slides owns its command contribution.
 *
 * `slides:start` keeps its id, name and active-file availability; only the
 * owner moved from App.tsx's shared core-command effect into this registrar,
 * called by the `slides` builtin plugin. The deck renderer stays shell-hosted
 * (view/panel registry is outside this command-type batch).
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type SlidesApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerSlidesCommands(app: SlidesApp): Array<() => void> {
  return [
    app.commands.register({
      id: "slides:start",
      name: () => t("cmd.startPresentation"),
      available: () => app.workspace.getActiveFile() !== null,
      callback: () => app.workspace.openModal("slides"),
    }),
  ];
}
