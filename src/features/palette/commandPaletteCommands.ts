/**
 * Issue #70 — command-palette owns its command contribution.
 *
 * The command id and hotkey are unchanged; only the owner moved from
 * App.tsx's shared core-command effect into this module, which the
 * `command-palette` builtin plugin calls from onload(). A structural app
 * subset keeps the registrar usable from both a full GeodeApp and the
 * PluginManager AppHandle without a whole-shape cast.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type CommandPaletteApp = Pick<GeodeApp, "workspace" | "commands">;

/** Move "app:command-palette" out of the shell; App no longer registers it. */
export function registerCommandPaletteCommands(app: CommandPaletteApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:command-palette",
      name: () => t("cmd.commandPalette"),
      hotkey: "Mod+P",
      callback: () => app.workspace.openModal("palette"),
    }),
  ];
}
