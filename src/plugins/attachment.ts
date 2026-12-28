import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerAttachCommand } from "@features/editor/attachCommand";
import { getActiveFileEditorView } from "@features/editor/activeEditorView";

/**
 * Issue #70 — the attachment feature as a real builtin plugin.
 *
 * Covers both surfaces that belong to the same feature: the read-only attachment
 * preview tabs (hosted by the App shell, gated on `plugins.isEnabled("attachment")`)
 * and the `editor:attach-file` insert-attachment command. The command id and
 * behavior are unchanged; only the owner moved from App.tsx's shared editor-command
 * effect to this plugin's onload. The PluginManager AppHandle's `commands.register`
 * Proxy tracks every disposer, so disable() unregisters the command and a
 * repeated enable() cannot duplicate an id.
 */
export const attachmentPlugin: GeodePlugin = {
  id: "attachment",
  name: () => t("settings.corePlugin.attachment"),
  description: () => t("settings.corePlugin.attachmentDesc"),
  version: "1.0.0",

  onload(app) {
    registerAttachCommand(app, () => getActiveFileEditorView(app));
  },
};
