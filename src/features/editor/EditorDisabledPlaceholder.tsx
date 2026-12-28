import { Icon } from "@app/icons";
import { useI18n } from "@core/i18n";

/**
 * Issue #70: rendered in place of the built-in editor when the editor plugin
 * is disabled. Replacing the view unmounts it, so its CodeMirror instance,
 * decorations and event listeners are torn down.
 */
export function EditorDisabledPlaceholder() {
  const t = useI18n();
  return (
    <div className="empty-state" data-testid="editor-disabled-placeholder">
      <div className="empty-state-card">
        <Icon name="file-text" size={30} />
        <h2>{t("editor.disabledTitle")}</h2>
        <div className="empty-state-hint">{t("editor.disabledDesc")}</div>
      </div>
    </div>
  );
}
