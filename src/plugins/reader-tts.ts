import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { READER_TTS_PLUGIN_ID } from "@features/readerTts/readerTtsEnabled";
import { registerReaderTtsCommands } from "@features/readerTts/readerTtsCommands";

/**
 * Read-aloud as a real built-in plugin owning the `tts` right-sidebar panel.
 *
 * The panel is shell-hosted; the plugin owns `app:show-tts` and gates the
 * panel's ribbon/tab entry. Disabling it hides the entry, degrades a persisted
 * panel via rightPanelRegistry, and stops any in-flight speech through the
 * shared session (App syncs `readerTtsSession.setEnabled`).
 */
export const readerTtsPlugin: GeodePlugin = {
  id: READER_TTS_PLUGIN_ID,
  name: () => t("settings.corePlugin.readerTts"),
  description: () => t("settings.corePlugin.readerTtsDesc"),
  version: "1.0.0",

  onload(app) {
    registerReaderTtsCommands(app);
  },
};
