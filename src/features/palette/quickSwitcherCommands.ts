/**
 * Issue #70 — quick-switcher owns its command contribution.
 *
 * `app:quick-switcher` keeps its id and `Mod+O` hotkey. The registrar is
 * shared-shape (a full GeodeApp and the PluginManager AppHandle both satisfy
 * it), so the owning plugin can re-register it from onload without a cast.
 * `editor:merge-file` deliberately stays in the shell: it belongs to the
 * note-merge feature, which reuses the switcher modal as a file picker.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type QuickSwitcherApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerQuickSwitcherCommands(app: QuickSwitcherApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:quick-switcher",
      name: () => t("cmd.quickSwitcher"),
      hotkey: "Mod+O",
      callback: () => app.workspace.openModal("switcher"),
    }),
  ];
}
