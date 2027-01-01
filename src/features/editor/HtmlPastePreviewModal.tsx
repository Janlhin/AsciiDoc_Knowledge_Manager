/**
 * Issue #394 — preview-and-confirm dialog for rich-text / HTML smart paste.
 * Shows the converted AsciiDoc / Markdown syntax in an editable textarea so
 * the user can inspect (and tweak) it before a single undoable CM transaction
 * inserts it. Escape / Cancel / overlay click discard the conversion.
 */
import { useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { useI18n } from "@core/i18n";
import "./smartHtmlPaste.scss";

export function HtmlPastePreviewModal({
  syntax,
  format,
  onConfirm,
  onCancel,
}: {
  syntax: string;
  format: "adoc" | "md";
  onConfirm: (syntax: string) => void;
  onCancel: () => void;
}) {
  const t = useI18n();
  const [value, setValue] = useState(syntax);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onConfirm(value);
    }
  };
  const onOverlayMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) onCancel();
  };

  return (
    <div className="modal-overlay" onMouseDown={onOverlayMouseDown} data-testid="smart-paste-overlay">
      <div
        className="modal-panel smart-paste-panel"
        role="dialog"
        aria-label={t("pastePreview.title")}
        data-testid="smart-paste-modal"
      >
        <div className="smart-paste-header">{t("pastePreview.title")}</div>
        <div className="smart-paste-desc">{t("pastePreview.desc", { format })}</div>
        <textarea
          className="smart-paste-textarea"
          data-testid="smart-paste-preview"
          aria-label={t("pastePreview.title")}
          value={value}
          autoFocus
          spellCheck={false}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="smart-paste-actions">
          <button
            className="smart-paste-btn"
            data-testid="smart-paste-cancel"
            onClick={onCancel}
          >
            {t("pastePreview.cancel")}
          </button>
          <button
            className="smart-paste-btn smart-paste-btn-primary"
            data-testid="smart-paste-confirm"
            onClick={() => onConfirm(value)}
          >
            {t("pastePreview.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
