/**
 * A3: three-way save-conflict resolution dialog.
 *
 * The buffer hit a checked-write conflict: the on-disk file diverged from the
 * baseline and the backend wrote nothing. The dialog shows the path and the
 * on-disk stat summary, then offers three resolutions — keep mine, take the
 * disk version, or save a copy — plus cancel, which leaves the dirty buffer
 * and the blocked conflict exactly as they are.
 *
 * All strings go through the i18n layer; no Chinese is hard-coded here.
 */
import { useEffect, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { useI18n } from "@core/i18n";
import type { ConflictAction } from "@core/documents";
import { summarizeConflict, type ConflictDialogState } from "./conflictController";
import "./conflict.scss";

interface ConflictModalProps {
  state: ConflictDialogState;
  busy?: boolean;
  onAction: (action: ConflictAction) => void;
  onCancel: () => void;
}

export function ConflictModal({ state, busy = false, onAction, onCancel }: ConflictModalProps) {
  const t = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const summary = summarizeConflict(state.outcome);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!busy && e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };

  const onOverlayMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!busy && e.target === e.currentTarget) onCancel();
  };

  const actions: Array<{
    action: ConflictAction;
    label: string;
    hint: string;
    primary: boolean;
  }> = [
    {
      action: "keep-mine",
      label: t("conflict.keepMine"),
      hint: t("conflict.keepMineHint"),
      primary: true,
    },
    {
      action: "accept-disk",
      label: t("conflict.acceptDisk"),
      hint: t("conflict.acceptDiskHint"),
      primary: false,
    },
    {
      action: "save-copy",
      label: t("conflict.saveCopy"),
      hint: t("conflict.saveCopyHint"),
      primary: false,
    },
  ];

  return (
    <div className="modal-overlay" onMouseDown={onOverlayMouseDown} data-testid="conflict-modal-overlay">
      <div
        ref={panelRef}
        className="modal-panel conflict-panel"
        role="dialog"
        aria-label={t("conflict.title")}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid="conflict-modal"
      >
        <div className="conflict-header">{t("conflict.title")}</div>

        <div className="conflict-body">
          <div className="conflict-path" data-testid="conflict-path">
            {t("conflict.pathLabel", { path: state.path })}
          </div>
          {summary.mtimeLabel !== undefined ? (
            <div className="conflict-summary" data-testid="conflict-summary">
              {t("conflict.diskSummary", {
                mtime: summary.mtimeLabel,
                size: summary.size ?? 0,
              })}
            </div>
          ) : (
            <div className="conflict-summary" data-testid="conflict-summary-unavailable">
              {t("conflict.summaryUnavailable")}
            </div>
          )}

          {state.error !== null && (
            <div className="conflict-error" role="alert" data-testid="conflict-error">
              {t("conflict.resolveFailed", { error: state.error })}
            </div>
          )}
        </div>

        <div className="conflict-actions">
          <button
            className="conflict-btn conflict-btn-cancel"
            disabled={busy}
            onClick={onCancel}
            data-testid="conflict-cancel"
          >
            {t("conflict.cancel")}
          </button>
          {actions.map(({ action, label, hint, primary }) => (
            <button
              key={action}
              className={`conflict-btn${primary ? " conflict-btn-primary" : ""}`}
              disabled={busy}
              onClick={() => onAction(action)}
              data-testid={`conflict-action-${action}`}
              data-action={action}
              title={hint}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
