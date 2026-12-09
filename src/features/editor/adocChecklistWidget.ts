/**
 * A7 follow-up: source-mode checkbox widgets for AsciiDoc interactive lists.
 *
 * The reading view hydrates real `<input>`s from the rendered DOM; this module
 * does the same job inside the CodeMirror source editor. There is no AsciiDoc
 * Lezer tree on the editor side, so a ViewPlugin reuses the core line scanner
 * and replaces the `[ ]` / `[x]` bracket span with a checkbox `WidgetType`.
 *
 * Gating: only scanner items flagged `interactive` by the `%interactive` block
 * attribute get a widget; plain `[ ]` lines stay inert source text, exactly
 * like the reading-view hydration pass.
 *
 * Clicks dispatch a line-local transaction change built by
 * `planAdocChecklistToggle` — one bracket character only, fully undoable, and
 * never a whole-document `setText`. The Markdown live-preview checkbox path
 * (`livePreview.ts`) is untouched; this slice registers only for `.adoc`.
 */
import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { t } from "@core/i18n";
import { parseAdocChecklist, planAdocChecklistToggle } from "@core/adocChecklist";

/** Checklist list line, mirrored from the core scanner for offset math. */
const CHECKLIST_LINE_RE = /^(\s*)([-*+.])\s+\[([^\]])\]\s*(.*)$/;

/**
 * Checkbox widget replacing the `[ ]` / `[x]` bracket span in source mode.
 * The original source text is preserved underneath the replaced range; only
 * the bracket three-character span is hidden behind the widget.
 */
class AdocChecklistWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }

  override eq(other: AdocChecklistWidget): boolean {
    return other.checked === this.checked;
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-live-checkbox";
    box.checked = this.checked;
    box.setAttribute("data-testid", "adoc-task-checkbox");
    box.setAttribute(
      "aria-label",
      this.checked ? t("editor.taskMarkIncomplete") : t("editor.taskMarkComplete"),
    );
    // mousedown would move the caret into the line and disturb the selection;
    // the click below owns the toggle.
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      e.preventDefault();
      const line = view.state.doc.lineAt(view.posAtDOM(box));
      const plan = planAdocChecklistToggle(view.state.doc.toString(), line.number - 1);
      if (!plan) return;
      view.dispatch({ changes: plan });
    });
    return box;
  }
}

/**
 * Rebuild checkbox decorations for the visible viewport. The core scanner runs
 * over the live document, but decorations are only emitted for items whose
 * source line falls inside a current visible range — off-screen items never
 * contribute a decoration.
 */
function buildDecorations(view: EditorView): DecorationSet {
  const doc = view.state.doc;
  const items = parseAdocChecklist(doc.toString()).filter((i) => i.interactive);
  if (items.length === 0) return Decoration.none;

  const marks: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    const startLine = doc.lineAt(from).number;
    const endLine = doc.lineAt(to).number;
    for (const item of items) {
      const lineNo = item.line + 1;
      if (lineNo < startLine || lineNo > endLine) continue;
      const line = doc.line(lineNo);
      if (!CHECKLIST_LINE_RE.test(line.text)) continue;
      const bracketIdx = line.text.indexOf("[");
      if (bracketIdx < 0) continue;
      const fromPos = line.from + bracketIdx;
      marks.push(
        Decoration.replace({ widget: new AdocChecklistWidget(item.checked) }).range(fromPos, fromPos + 3),
      );
    }
  }
  return Decoration.set(marks, true);
}

/**
 * Adoc-only editor slice: source-mode checklist checkboxes. Empty for `.md`,
 * so the Markdown live-preview path is unchanged.
 */
export function adocChecklistWidgetExtensions(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDecorations(view);
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildDecorations(update.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}
