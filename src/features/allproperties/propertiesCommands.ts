/**
 * Issue #70 — Properties owns its two command contributions.
 *
 * `app:show-all-properties` (vault-wide properties) and
 * `app:show-file-properties` (current note's properties) keep their ids; only
 * the owner moved from App.tsx's shared core-command effect into this registrar,
 * called by the `properties` builtin plugin. Both panels stay shell-hosted.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type PropertiesApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerPropertiesCommands(app: PropertiesApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-all-properties",
      name: () => t("cmd.showAllProperties"),
      callback: () => app.workspace.setRightPanel("allproperties"),
    }),
    // R214 (G3 §10): reveal the FilePropertiesPanel (current note's properties) —
    // Obsidian's "Show file properties" core command, the twin of "Show all properties".
    app.commands.register({
      id: "app:show-file-properties",
      name: () => t("cmd.showFileProperties"),
      callback: () => app.workspace.setRightPanel("fileproperties"),
    }),
  ];
}
