/**
 * Issue #70 — the note-export feature owns its command contribution.
 *
 * `app:export-html` and `app:export-pdf` keep their ids, names and the
 * active-file `available` guard; only the owner moved from App.tsx's shared
 * core-command effect to this registrar, called by the `export` builtin plugin's
 * onload. The pure render/export/print functions stay in `./export`; this module
 * only wires them to the command registry. The AppHandle Proxy tracks the
 * disposer, so disable() unregisters the commands and a repeated enable()
 * cannot duplicate an id.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { exportActiveNoteHtml, printActiveNote, type ExportDeps } from "./export";

export type ExportApp = ExportDeps & Pick<GeodeApp, "commands">;

/** Register the export command set. Returns disposers tracked by the plugin handle. */
export function registerExportCommands(app: ExportApp): Array<() => void> {
  const hasActiveFile = () => app.workspace.getActiveFile() !== null;
  return [
    app.commands.register({
      id: "app:export-html",
      name: () => t("cmd.exportHtml"),
      available: hasActiveFile,
      callback: () => void exportActiveNoteHtml(app),
    }),
    app.commands.register({
      id: "app:export-pdf",
      name: () => t("cmd.exportPdf"),
      available: hasActiveFile,
      callback: () => void printActiveNote(app),
    }),
  ];
}
