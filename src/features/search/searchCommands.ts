/**
 * Issue #70 — the global search panel owns its command contribution.
 *
 * The single command id (`app:show-search`) and the `Mod+Shift+F` hotkey are
 * unchanged; only the owner moved from App.tsx's shared core-command effect to
 * this registrar, called by the `search` builtin plugin's onload. The
 * registrar is shared-shape: a full GeodeApp and the PluginManager AppHandle
 * both satisfy it, so the plugin can register the command without a cast.
 *
 * The in-editor find/replace commands live in `@features/editor/searchCommands`
 * and are deliberately unrelated to this panel command.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type SearchApp = Pick<GeodeApp, "workspace" | "commands">;

/**
 * Register the global search command. Returns disposers; the plugin's
 * AppHandle Proxy tracks them, so disable() unregisters the command and a
 * repeated enable() cannot duplicate the id.
 */
export function registerSearchCommands(app: SearchApp): Array<() => void> {
  const { workspace, commands } = app;
  return [
    commands.register({
      id: "app:show-search",
      name: () => t("cmd.showSearch"),
      hotkey: "Mod+Shift+F", // R185: Obsidian global-search default key (calibration)
      callback: () => workspace.setLeftPanel("search"),
    }),
  ];
}
