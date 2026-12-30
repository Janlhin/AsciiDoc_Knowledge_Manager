/**
 * Read-aloud owns its command contribution (`app:show-tts`), following the
 * same plugin-registration pattern as the other right-sidebar panels. The
 * command is registered only while the reader-tts plugin is enabled.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type ReaderTtsCommandApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerReaderTtsCommands(app: ReaderTtsCommandApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-tts",
      name: () => t("cmd.showTts"),
      callback: () => app.workspace.setRightPanel("tts"),
    }),
  ];
}
