import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerEditorCommands } from "@features/editor/editorCommands";

/**
 * Issue #70 — the built-in editor (CodeMirror editor + its command set) as a
 * real builtin plugin.
 *
 * The editor command ids (`editor:toggle-fold-properties`, `editor:fold-all`,
 * `editor:add-property`, … and the format/block-ref/motion/edit/link/table/
 * search registrar suites) are unchanged; only the owner moved from App.tsx's
 * boot effect to this plugin. onload receives the PluginManager AppHandle,
 * whose `commands.register` Proxy tracks every disposer, so disable()
 * unregisters the commands and a repeated enable() cannot duplicate an id.
 *
 * The EditorPane view itself is gated in the shell against
 * `plugins.isEnabled("editor")`; when disabled, a placeholder replaces it.
 */
export const editorPlugin: GeodePlugin = {
  id: "editor",
  name: () => t("settings.corePlugin.editor"),
  description: () => t("settings.corePlugin.editorDesc"),
  version: "1.0.0",

  onload(app) {
    registerEditorCommands(app);
  },
};
