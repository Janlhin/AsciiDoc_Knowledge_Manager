/**
 * Issue #70 — templates owns its two command contributions.
 *
 * Both ids and the one-shot `templatePickerMode` handoff are unchanged; only
 * the owner moved from App.tsx's shared effect to this registrar, called by
 * the `templates` builtin plugin. Dependency direction stays acyclic:
 * this module imports only core/templates, while note-composer's registrar
 * imports `expandExtractTemplate` from that same core module — neither
 * plugin imports the other.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { templatePickerMode } from "@core/templates";

export type TemplateApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerTemplateCommands(app: TemplateApp): Array<() => void> {
  return [
    app.commands.register({
      id: "editor:insert-template",
      name: () => t("cmd.insertTemplate"),
      available: () => app.workspace.getActiveTab()?.filePath != null,
      callback: () => {
        const tab = app.workspace.getActiveTab();
        if (!tab || !tab.filePath) return;
        // reading view has no cursor — flip to an editable mode first
        if (tab.mode === "preview") app.workspace.setTabMode(tab.id, "live");
        // one-shot mode handoff: set BEFORE opening, the modal reads on mount
        templatePickerMode.set("insert");
        app.workspace.openModal("templates");
      },
    }),
    app.commands.register({
      id: "app:new-note-from-template",
      name: () => t("cmd.newNoteFromTemplate"),
      callback: () => {
        templatePickerMode.set("create");
        app.workspace.openModal("templates");
      },
    }),
  ];
}
