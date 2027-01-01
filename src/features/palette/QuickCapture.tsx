/**
 * Issue #397 — one-line Quick Capture input.
 *
 * Reuses the command palette's modal shell classes (no new SCSS). Enter writes a
 * fresh `00 Inbox/YYYYMMDD-HHmmss.adoc` via `createQuickCapture` and opens it for
 * further editing; Escape / overlay click (handled globally / here) dismisses
 * without writing. The draft store lets selection/clipboard commands append text
 * even while this modal is already visible.
 */
import { useEffect } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { useApp } from "@app/AppContext";
import { useStore } from "@core/store";
import { useI18n } from "@core/i18n";
import { createQuickCapture, quickCaptureDraft } from "@core/quickCapture";
import "./palette.scss";

export function QuickCaptureModal() {
  const app = useApp();
  const t = useI18n();
  const draft = useStore(quickCaptureDraft);

  useEffect(() => () => quickCaptureDraft.set(""), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") app.workspace.closeModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [app.workspace]);

  const close = () => app.workspace.closeModal();

  const submit = () => {
    const text = draft;
    close();
    void createQuickCapture(app.vault, app.workspace, new Date(), text);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  };

  const onOverlayMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) close();
  };

  return (
    <div className="modal-overlay" onMouseDown={onOverlayMouseDown} data-testid="quick-capture">
      <div className="modal-panel" role="dialog" aria-label={t("quickCapture.aria")}>
        <div className="palette-input-wrap">
          <textarea
            className="palette-input quick-capture-input"
            rows={1}
            autoFocus
            value={draft}
            onChange={(e) => quickCaptureDraft.set(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t("quickCapture.placeholder")}
            spellCheck={false}
            data-testid="quick-capture-input"
          />
        </div>
      </div>
    </div>
  );
}
