import type { EditorView } from "@codemirror/view";
import { t } from "@core/i18n";
import type { AppHandle, GeodePlugin } from "@core/plugins";
import { registerComposerCommands } from "@features/editor/noteComposerCommands";

/**
 * Issue #70 — second pilot: a COMMAND-CONTRIBUTING builtin plugin.
 *
 * The composer command ids (`editor:extract-selection`, `editor:move-heading`)
 * are unchanged; only their owner moved from App.tsx's effect to this plugin.
 * `onload` receives PluginManager's AppHandle, whose `commands.register` Proxy
 * tracks every disposer, so `disable()` unregisters both commands with no
 * explicit onunload. The view getter stays lazy: plugins load before React
 * mounts any editor, so it must resolve the ACTIVE-FILE view at call time —
 * never at onload time.
 */
function activeFileEditorView(app: AppHandle): EditorView | null {
  const active = app.documents.getActiveView();
  if (!active || active.path !== app.workspace.getActiveFile()) return null;
  return active.view;
}

export const noteComposerPlugin: GeodePlugin = {
  id: "note-composer",
  name: () => t("settings.section.noteComposer"),
  description: () => t("settings.corePlugin.noteComposerDesc"),
  version: "1.0.0",

  onload(app) {
    // The AppHandle Proxy collects both disposers; PluginManager.disable()
    // calls them (and no others), so repeated enable/disable cannot duplicate
    // or leak a command id.
    registerComposerCommands(app, () => activeFileEditorView(app));
  },
};
