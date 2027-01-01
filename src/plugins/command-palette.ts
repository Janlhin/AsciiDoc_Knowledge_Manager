import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerCommandPaletteCommands } from "@features/palette/commandPaletteCommands";

/**
 * Issue #70 — third batch: the command palette contributes its own command.
 *
 * `app:command-palette` keeps its id and `Mod+P` hotkey. onload receives the
 * PluginManager AppHandle; its `commands.register` Proxy tracks the disposer,
 * so `disable()` unregisters the command and a later `enable()` cannot leave
 * a duplicate id behind. The palette modal is still hosted by the shell —
 * a view/panel registry is out of this batch's scope.
 */
/**
 * PluginManager's AppHandle tracks disposers returned by `commands.register`,
 * but `registerCommandPaletteCommands` deliberately uses the base registry to
 * fold all command removals into one revision bump and hands back a composite
 * disposer. Until AppHandle exposes `trackDisposer`, release that composite
 * disposer from `onunload` (which PluginManager.teardown always calls).
 */
const activeDisposers: Array<() => void> = [];

export const commandPalettePlugin: GeodePlugin = {
  id: "command-palette",
  name: () => t("settings.section.commandPalette"),
  description: () => t("settings.corePlugin.commandPaletteDesc"),
  version: "1.0.0",

  onload(app) {
    let tracked = false;
    const handle = {
      ...app,
      trackDisposer: (dispose: () => void) => {
        tracked = true;
        activeDisposers.push(dispose);
      },
    };
    const [disposeAll] = registerCommandPaletteCommands(handle);
    if (!tracked && disposeAll) activeDisposers.push(disposeAll);
  },

  onunload() {
    activeDisposers.pop()?.();
  },
};
