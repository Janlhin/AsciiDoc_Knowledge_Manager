/**
 * Issue #394 — rich-text / HTML smart paste entry point.
 *
 * Opt-in via `geode.pasteHtmlAsSyntax` (default false). On Ctrl+V with a
 * `text/html` clipboard payload, converts the sanitized HTML to the current
 * file's syntax and hands a draft to EditorPane for preview + confirmation.
 * Plain-text paste and image paste are never consumed here, so CM's default
 * paste and R17 image ingestion keep zero regression.
 *
 * Confirmation is a SINGLE CM transaction (see `applyHtmlPasteDraft`) so the
 * insert is one undo step through the handle-owned history and is forwarded
 * once by DocumentManager's sync glue.
 */
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { convertHtmlToSyntax } from "@core/htmlToSyntax";
import { formatOfPath, type DocFormat } from "@core/parsers/indexable";

export interface HtmlPasteDraft {
  view: EditorView;
  /** selection range captured when the paste occurred */
  from: number;
  to: number;
  syntax: string;
  format: DocFormat;
  /** doc identity at paste time — detects stale offsets if the doc changed meanwhile */
  docAtStart: EditorView["state"]["doc"];
}

/** CM6 extension: detect `text/html` on paste and open a preview draft. */
export function smartHtmlPaste(
  enabled: () => boolean,
  getPath: () => string,
  onPreview: (draft: HtmlPasteDraft) => void,
): Extension {
  return EditorView.domEventHandlers({
    paste: (event, view) => {
      if (!enabled()) return false;
      const dt = event.clipboardData;
      if (!dt) return false;
      // Mixed rich-text + image payloads belong to attachmentIngest (R17).
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) return false;
      }
      const html = dt.getData("text/html");
      if (!html) return false;
      const format = formatOfPath(getPath());
      const syntax = convertHtmlToSyntax(html, format);
      // Plain text / unsupported format / unconvertible → CM default paste.
      if (syntax === null) return false;
      event.preventDefault();
      const sel = view.state.selection.main;
      onPreview({ view, from: sel.from, to: sel.to, syntax, format, docAtStart: view.state.doc });
      return true;
    },
  });
}

/**
 * Commit a previewed draft in one undoable transaction. If the document
 * changed while the preview was open, stale [from, to] offsets are discarded
 * and the syntax is inserted at the current cursor instead (mirrors
 * `ingestFiles`' conservative clamp).
 */
export function applyHtmlPasteDraft(draft: HtmlPasteDraft, syntax: string): void {
  const { view } = draft;
  if (!view.dom.isConnected) return;
  let from = draft.from;
  let to = draft.to;
  if (view.state.doc !== draft.docAtStart) {
    from = to = view.state.selection.main.head;
  }
  const len = view.state.doc.length;
  from = Math.min(Math.max(0, from), len);
  to = Math.min(Math.max(from, to), len);
  view.dispatch({
    changes: { from, to, insert: syntax },
    selection: { anchor: from + syntax.length },
    userEvent: "input.paste",
    scrollIntoView: true,
  });
}
