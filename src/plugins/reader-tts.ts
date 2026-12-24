import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { READER_TTS_PLUGIN_ID } from "@features/readerTts/readerTtsEnabled";

/**
 * Issue #70 — the reading-view read-aloud bar as a real built-in plugin.
 *
 * The feature contributes no palette command, hotkey, persisted store or
 * context-menu item: its only surface is the `ReaderTtsBar` mounted in the
 * reading view. That bar owns its speech controller and tears it down on
 * unmount (the controller's `dispose()` cancels any in-flight utterance), so
 * disabling the plugin simply unmounts the bar through the EditorPane gate —
 * no dangling speech synthesis remains, and no explicit onunload stop hook is
 * needed here.
 *
 * The enabled flag is read by the EditorPane gate via `isReaderTtsEnabled`;
 * re-enable re-mounts a fresh bar with its own controller.
 */
export const readerTtsPlugin: GeodePlugin = {
  id: READER_TTS_PLUGIN_ID,
  name: () => t("settings.corePlugin.readerTts"),
  description: () => t("settings.corePlugin.readerTtsDesc"),
  version: "1.0.0",

  onload() {
    // No command / event / status-bar contribution to register; the bar is
    // mounted reactively by the host view once this plugin is enabled.
  },
};
