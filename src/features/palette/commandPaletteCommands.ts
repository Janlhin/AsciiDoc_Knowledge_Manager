/**
 * Issue #70 — command-palette owns its command contribution.
 *
 * The command id and hotkey are unchanged; only the owner moved from
 * App.tsx's shared core-command effect into this module, which the
 * `command-palette` builtin plugin calls from onload(). A structural app
 * subset keeps the registrar usable from both a full GeodeApp and the
 * PluginManager AppHandle without a whole-shape cast.
 *
 * Issue #398 — also contributes the "Manage command chains" entry point and
 * keeps stored chains registered as ordinary commands in the registry. All
 * registrations are torn down by one tracked disposer so disabling the plugin
 * removes them together with a single revision bump.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { CommandRegistry } from "@core/commands";
import {
  CANCEL_CHAIN_COMMAND_ID,
  MANAGE_CHAINS_COMMAND_ID,
  commandChainRunner,
  registerCommandChainCommands,
} from "@core/commandChains";
import { requestSettingsSection } from "@core/settingsNav";

export type CommandPaletteApp = Pick<GeodeApp, "workspace" | "commands"> & {
  /** composite disposer hook supplied by PluginManager's AppHandle */
  trackDisposer?: (dispose: () => void) => void;
};

const PALETTE_COMMAND_ID = "app:command-palette";

/** Move "app:command-palette" out of the shell; App no longer registers it. */
export function registerCommandPaletteCommands(app: CommandPaletteApp): Array<() => void> {
  // Register through the base prototype so a plugin's command proxy does not
  // track each command separately; `trackDisposer` owns the composite cleanup.
  const register = (cmd: Parameters<CommandRegistry["register"]>[0]) =>
    CommandRegistry.prototype.register.call(app.commands, cmd);
  register({
    id: "app:command-palette",
    name: () => t("cmd.commandPalette"),
    hotkey: "Mod+P",
    callback: () => app.workspace.openModal("palette"),
  });
  register({
    id: "app:manage-command-chains",
    name: () => t("cmd.manageCommandChains"),
    callback: () => {
      requestSettingsSection("command-palette");
      app.workspace.openModal("settings");
    },
  });
  register({
    id: "app:cancel-command-chain",
    name: () => t("cmd.cancelCommandChain"),
    available: () => commandChainRunner.isRunning(),
    callback: () => commandChainRunner.cancel(),
  });
  const disposeChains = registerCommandChainCommands(app.commands);
  const disposeAll = () => {
    disposeChains();
    app.commands.removeByIds([PALETTE_COMMAND_ID, MANAGE_CHAINS_COMMAND_ID, CANCEL_CHAIN_COMMAND_ID]);
  };
  app.trackDisposer?.(disposeAll);
  return [disposeAll];
}
