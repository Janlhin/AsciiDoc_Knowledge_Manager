import { useI18n } from "@core/i18n";
import { ReaderTtsBar } from "./ReaderTtsBar";
import "./readerTtsPanel.scss";

/** Right-sidebar panel hosting the shared read-aloud controls. The active
 *  reading view attaches itself to `readerTtsSession`; this panel never owns
 *  content refs or a separate controller. */
export function ReaderTtsPanel() {
  const t = useI18n();
  return (
    <div className="reader-tts-panel" data-testid="reader-tts-panel">
      <div className="reader-tts-panel-heading">{t("app.tabTts")}</div>
      <ReaderTtsBar />
      <p className="reader-tts-panel-note">{t("readerTts.localOnly")}</p>
    </div>
  );
}
