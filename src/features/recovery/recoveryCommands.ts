/**
 * Issue #70 — file-recovery owns its command contribution.
 *
 * `editor:file-recovery` keeps its id, name and active-file availability gate
 * (no default hotkey, same as Obsidian's core File recovery plugin). Only the
 * owner moved from App.tsx's shared core-command effect into this registrar, which
 * the `file-recovery` builtin plugin calls from onload(). The RecoveryModal
 * stays shell-hosted; the plugin lifecycle gates the toggle and closes an open
 * modal on disable.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type RecoveryApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerRecoveryCommands(app: RecoveryApp): Array<() => void> {
  return [
    app.commands.register({
      id: "editor:file-recovery",
      name: () => t("cmd.fileRecovery"),
      available: () => app.workspace.getActiveFile() !== null,
      callback: () => app.workspace.openModal("recovery"),
    }),
  ];
}
