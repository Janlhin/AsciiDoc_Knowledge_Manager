/**
 * Issue #404 — large-note editing guard.
 *
 * Wraps the editable (CodeMirror) branch of a pane. When the open file is an
 * editable text note whose size is strictly above `geode.largeNoteEditorWarnKb`
 * (default 1024 KB), the editor is NOT mounted first: the user picks between
 * 「只读预览」 (reading view only, no CM6 buffer) and 「仍要编辑」 (mount the
 * full editor). Attachment tabs never pass through here (`AttachmentView` /
 * structured previews own them and stay governed by `heavyLoadMode`), and the
 * pure predicate also excludes non-text paths as a second line of defence.
 *
 * Choices are remembered per path for the session (see `@core/largeNote`):
 * `edit` stops asking; `preview` re-engages the guard if the user later tries
 * to switch the tab into live/source editing.
 */
import { useEffect, useState, type ReactNode } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";
import {
  formatNoteSize,
  getLargeNoteChoice,
  isLargeTextNote,
  largeNoteEditorWarnKb,
  setLargeNoteChoice,
  type LargeNoteChoice,
} from "@core/largeNote";
import type { TabState } from "@core/types";

export function LargeNoteGuard({ tab, children }: { tab: TabState; children: ReactNode }) {
  const app = useApp();
  const t = useI18n();
  const warnKb = useStore(largeNoteEditorWarnKb);
  const path = tab.filePath;

  const [size, setSize] = useState<number | undefined>(() => fileSize(app, path));
  const [choice, setChoice] = useState<LargeNoteChoice | null>(() =>
    path === null ? null : getLargeNoteChoice(path),
  );

  // Re-seed on path change and resolve the size from the vault listing, falling
  // back to a stat() when the node is not listed (e.g. just created).
  useEffect(() => {
    setChoice(path === null ? null : getLargeNoteChoice(path));
    if (path === null) {
      setSize(undefined);
      return;
    }
    const known = fileSize(app, path);
    if (known !== undefined) {
      setSize(known);
      return;
    }
    let cancelled = false;
    void app.vault.stat(path).then(
      (stat) => {
        if (!cancelled) setSize(stat?.size);
      },
      () => {
        /* vanished / unreadable — EditorPane reports the open failure */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [app, path]);

  const large = isLargeTextNote(path, size, warnKb);
  const blocked =
    large && path !== null && (choice === null || (choice === "preview" && tab.mode !== "preview"));
  if (!blocked) return <>{children}</>;

  const choosePreview = (): void => {
    setLargeNoteChoice(path, "preview");
    setChoice("preview");
    if (tab.mode !== "preview") app.workspace.setTabMode(tab.id, "preview");
  };
  const chooseEdit = (): void => {
    setLargeNoteChoice(path, "edit");
    setChoice("edit");
  };

  return (
    <div className="large-note-guard" data-testid="large-note-guard" data-path={path}>
      <div className="large-note-guard-card">
        <Icon name="file-text" size={28} />
        <div className="large-note-guard-title">
          {t("editor.largeNoteTitle", { name: tab.title })}
        </div>
        <div className="large-note-guard-desc">
          {t("editor.largeNoteDesc", {
            size: formatNoteSize(size ?? 0),
            limit: `${warnKb} KB`,
          })}
        </div>
        <div className="large-note-guard-actions">
          <button
            type="button"
            className="large-note-guard-btn"
            data-testid="large-note-preview"
            onClick={choosePreview}
          >
            {t("editor.largeNotePreview")}
          </button>
          <button
            type="button"
            className="large-note-guard-btn is-primary"
            data-testid="large-note-edit"
            onClick={chooseEdit}
          >
            {t("editor.largeNoteEdit")}
          </button>
        </div>
      </div>
    </div>
  );
}

function fileSize(app: ReturnType<typeof useApp>, path: string | null): number | undefined {
  if (path === null) return undefined;
  return app.vault.getFiles().find((f) => f.path === path)?.size;
}
