/**
 * AsciiDoc source-mode typing assists.
 *
 * Pure decision helpers (no CodeMirror/DOM dependency) plus thin CM6 adapters.
 * All edits are expressed as absolute document offsets so they can be exercised
 * directly in unit tests and dispatched through the normal editor transaction
 * path, keeping autosave and write-gate behaviour untouched.
 */
import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";
import { autoPairMarkdown } from "@core/appearance";
import type { WrapEdit } from "@core/bracketWrap";
import { formatOfPath } from "@core/parsers/indexable";
import { initialAdocBlockState, scanAsciiDocLine, type AdocBlockState } from "./asciidocLanguage";

/** Inline delimiters wrapped around a non-empty selection in AsciiDoc notes. */
export const ADOC_WRAP_CHARS: ReadonlySet<string> = new Set([
  "*",
  "_",
  "`",
  "~",
  "^",
  "+",
  "#",
]);

/** Delimiter lines that open (and later close) a delimited AsciiDoc block. */
const ADOC_BLOCK_DELIM_RE = /^(\s*)(={4}|-{4}|_{4}|\*{4}|\+{4}|\.{4}|\/{4}|\${4}|--)\s*$/;
const ADOC_LIST_RE = /^(\s*)([-*]|\d+\.|[a-zA-Z]\))\s+(.*)$/;
const ADOC_ATTR_LINE_RE = /^:([A-Za-z0-9_-]+)$/;

/** Common document attribute entries offered at the start of a line. */
export const ADOC_ATTRIBUTE_ENTRIES: ReadonlyArray<{ name: string; value: string }> = [
  { name: "toc", value: "" },
  { name: "sectnums", value: "" },
  { name: "icons", value: "font" },
  { name: "source-highlighter", value: "highlight.js" },
  { name: "imagesdir", value: "images" },
  { name: "author", value: "" },
  { name: "revnumber", value: "" },
  { name: "doctype", value: "book" },
  { name: "idprefix", value: "" },
  { name: "idseparator", value: "-" },
  { name: "linkattrs", value: "" },
  { name: "experimental", value: "" },
];

/** Block attribute lines offered at the start of a line. */
export const ADOC_BLOCK_ATTRS: ReadonlyArray<string> = [
  "NOTE",
  "TIP",
  "IMPORTANT",
  "WARNING",
  "CAUTION",
  "source",
  "example",
  "quote",
  "sidebar",
  "verse",
  "literal",
  "pass",
  "abstract",
];

interface AdocLine {
  text: string;
  start: number;
  end: number;
}

/** Split preserving exact offsets; a trailing CR is excluded from `end`. */
function splitLines(doc: string): AdocLine[] {
  const out: AdocLine[] = [];
  let start = 0;
  for (let i = 0; i < doc.length; i += 1) {
    if (doc.charCodeAt(i) !== 10) continue;
    const end = i > start && doc.charCodeAt(i - 1) === 13 ? i - 1 : i;
    out.push({ text: doc.slice(start, end), start, end });
    start = i + 1;
  }
  out.push({ text: doc.slice(start), start, end: doc.length });
  return out;
}

/** Block state immediately before the line containing `offset` (reuses the
 *  source-mode lexer). The line being edited never contributes to its own
 *  opening state. */
export function adocBlockStateAt(doc: string, offset: number): AdocBlockState {
  const lines = splitLines(doc);
  const target = lines.find((l) => offset >= l.start && offset <= l.end);
  const stop = target ? target.start : doc.length;
  let state = initialAdocBlockState();
  for (const line of lines) {
    if (line.start >= stop) break;
    state = scanAsciiDocLine(line.text, state).state;
  }
  return state;
}

function inVerbatimOrComment(doc: string, offset: number): boolean {
  const state = adocBlockStateAt(doc, offset);
  return state.inCode || state.inComment;
}

/**
 * Wrap a non-empty selection with an AsciiDoc inline delimiter. The inner text
 * stays selected so a second keystroke builds the unconstrained form (`**`,
 * `__`, `` `` ``, `++`).
 */
export function adocWrapInput(
  doc: string,
  from: number,
  to: number,
  ch: string,
): WrapEdit | null {
  if (to <= from || ch.length !== 1 || !ADOC_WRAP_CHARS.has(ch)) return null;
  if (inVerbatimOrComment(doc, from)) return null;
  const selected = doc.slice(from, to);
  return {
    changes: { from, to, insert: ch + selected + ch },
    selection: { anchor: from + 1, head: to + 1 },
  };
}

/**
 * Typing the second `<` at an existing `<` opens a `<<…>>` cross-reference with
 * the caret between the markers. `xref:target[…]` gets its closing `]` from the
 * standard bracket pairing, and completion offers known vault targets.
 */
export function adocShortXrefInput(
  doc: string,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  if (text !== "<" || to !== from || from < 1) return null;
  if (doc.slice(from - 1, from) !== "<") return null;
  if (doc.slice(to, to + 2) === ">>") return null;
  if (inVerbatimOrComment(doc, from)) return null;
  return {
    changes: { from: from - 1, to, insert: "<<>>" },
    selection: { anchor: from + 1, head: from + 1 },
  };
}

/** Typing `:` at the end of `:name` completes the `:name: value` entry header. */
export function adocAttributeColonInput(
  doc: string,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  if (text !== ":" || to !== from || inVerbatimOrComment(doc, from)) return null;
  const line = splitLines(doc).find((l) => from >= l.start && from <= l.end);
  if (!line || from !== line.end) return null;
  if (!ADOC_ATTR_LINE_RE.test(line.text.slice(0, from - line.start))) return null;
  return {
    changes: { from, to, insert: ": " },
    selection: { anchor: from + 2, head: from + 2 },
  };
}

/**
 * Typing `+` on an empty line directly after a paragraph line appends the
 * explicit AsciiDoc hard line break (` +` at the end of the previous line) and
 * parks the caret on the following line ready for the continuation text.
 */
export function adocPlusBreakInput(
  doc: string,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  if (text !== "+" || to !== from || inVerbatimOrComment(doc, from)) return null;
  const lines = splitLines(doc);
  const idx = lines.findIndex((l) => from >= l.start && from <= l.end);
  if (idx < 1) return null;
  const line = lines[idx];
  if (line.text !== "" || from !== line.start) return null;
  const prev = lines[idx - 1];
  const prevText = prev.text.trim();
  if (
    prevText === "" ||
    ADOC_BLOCK_DELIM_RE.test(prevText) ||
    prevText.startsWith(":") ||
    prevText.startsWith("[") ||
    prevText.startsWith("//") ||
    /^={1,6}\s+/.test(prevText)
  ) {
    return null;
  }
  const next = lines[idx + 1];
  if (next !== undefined && next.text !== "") return null;
  const insert = " +\n";
  const caret = prev.end + insert.length;
  return {
    changes: { from: prev.end, to: line.start, insert },
    selection: { anchor: caret, head: caret },
  };
}

/**
 * Enter on a delimiter-only line at the end of a block opens a paired closer on
 * the following line and parks the caret on the blank line between them.
 * Closing an already open block never creates a second pair.
 */
export function adocBlockDelimiterEnter(doc: string, from: number, to: number): WrapEdit | null {
  if (to !== from || inVerbatimOrComment(doc, from)) return null;
  const lines = splitLines(doc);
  const line = lines.find((l) => from >= l.start && from <= l.end);
  if (!line || from !== line.end) return null;
  const m = ADOC_BLOCK_DELIM_RE.exec(line.text);
  if (!m) return null;
  const state = adocBlockStateAt(doc, line.start);
  if (state.inCompound || state.inCode || state.inComment) return null;
  const indent = m[1];
  const delim = m[2];
  return {
    changes: { from: line.end, to: line.end, insert: `\n\n${indent}${delim}` },
    selection: { anchor: line.end + 1, head: line.end + 1 },
  };
}

/** Enter continues an AsciiDoc list marker; Enter on an empty item exits the list. */
export function adocListEnter(doc: string, from: number, to: number): WrapEdit | null {
  if (to !== from || inVerbatimOrComment(doc, from)) return null;
  const lines = splitLines(doc);
  const line = lines.find((l) => from >= l.start && from <= l.end);
  if (!line || from !== line.end) return null;
  const m = ADOC_LIST_RE.exec(line.text);
  if (!m) return null;
  const indent = m[1];
  const marker = m[2];
  if (m[3].trim() === "") {
    return {
      changes: { from: line.start, to: line.end, insert: "" },
      selection: { anchor: line.start, head: line.start },
    };
  }
  const insert = `\n${indent}${marker} `;
  return {
    changes: { from: line.end, to: line.end, insert },
    selection: { anchor: line.end + insert.length, head: line.end + insert.length },
  };
}

/** Combined typing assist (selection wrap + xref + attribute line + `+` break). */
export function adocAssistInput(
  doc: string,
  from: number,
  to: number,
  text: string,
): WrapEdit | null {
  return (
    adocWrapInput(doc, from, to, text) ??
    adocShortXrefInput(doc, from, to, text) ??
    adocAttributeColonInput(doc, from, to, text) ??
    adocPlusBreakInput(doc, from, to, text)
  );
}

/** Combined Enter assist (delimited block pairing). List continuation lives in
 *  the smart-lists extension so its own toggle controls it. */
export function adocAssistEnter(doc: string, from: number, to: number): WrapEdit | null {
  return adocBlockDelimiterEnter(doc, from, to);
}

function dispatchEdit(view: EditorView, edit: WrapEdit): void {
  view.dispatch({
    changes: edit.changes,
    selection: { anchor: edit.selection.anchor, head: edit.selection.head },
    userEvent: "input.type",
    scrollIntoView: true,
  });
}

/** Typing assists for `.adoc` views; `off` installs nothing. */
export function adocAssistExtensions(on: boolean): Extension[] {
  if (!on) return [];
  return [
    Prec.high(
      EditorView.inputHandler.of((view, from, to, text) => {
        const edit = adocAssistInput(view.state.doc.toString(), from, to, text);
        if (!edit) return false;
        dispatchEdit(view, edit);
        return true;
      }),
    ),
    Prec.high(
      keymap.of([
        {
          key: "Enter",
          run: (view) => {
            const { from, to } = view.state.selection.main;
            const edit = adocAssistEnter(view.state.doc.toString(), from, to);
            if (!edit) return false;
            dispatchEdit(view, edit);
            return true;
          },
        },
      ]),
    ),
  ];
}

/** AsciiDoc list continuation only (gated by the smart-lists setting). */
export function adocSmartListExtension(on: boolean): Extension[] {
  if (!on) return [];
  return [
    Prec.high(
      keymap.of([
        {
          key: "Enter",
          run: (view) => {
            const { from, to } = view.state.selection.main;
            const edit = adocListEnter(view.state.doc.toString(), from, to);
            if (!edit) return false;
            dispatchEdit(view, edit);
            return true;
          },
        },
      ]),
    ),
  ];
}

/**
 * Completion for AsciiDoc attribute entries, block attribute lines and xref
 * targets. Gated by the same syntax-assist setting and `.adoc` format.
 */
export function adocCompletionSource(app: GeodeApp, getPath: () => string) {
  return (ctx: CompletionContext): CompletionResult | null => {
    if (!autoPairMarkdown.get() || formatOfPath(getPath()) !== "adoc") return null;
    const doc = ctx.state.doc.toString();
    const line = ctx.state.doc.lineAt(ctx.pos);
    if (inVerbatimOrComment(doc, line.from)) return null;
    const prefix = line.text.slice(0, ctx.pos - line.from);

    const attr = /^:([A-Za-z0-9_-]*)$/.exec(prefix);
    if (attr) {
      return {
        from: line.from + 1,
        options: ADOC_ATTRIBUTE_ENTRIES.map(
          (e): Completion => ({
            label: e.name,
            detail: e.value ? `:${e.name}: ${e.value}` : `:${e.name}:`,
            apply: `${e.name}: ${e.value}`,
          }),
        ),
        validFor: /^[A-Za-z0-9_-]*$/,
      };
    }

    const blockAttr = /^\[([A-Za-z0-9_,-]*)$/.exec(prefix);
    if (blockAttr) {
      return {
        from: line.from + 1,
        options: ADOC_BLOCK_ATTRS.map(
          (name): Completion => ({ label: name, apply: `${name}]\n` }),
        ),
        validFor: /^[A-Za-z0-9_,-]*$/,
      };
    }

    const xref = /(?:xref:|<<)([^\[\]<>\s]*)$/.exec(prefix);
    if (xref) {
      const short = xref[0].startsWith("<<");
      const closing = short ? ">>" : "]";
      const targetStart = line.from + xref.index + (short ? 2 : 5);
      const files = app.vault.getIndexableFiles();
      const options: Completion[] = files.map((f) => {
        const target = f.path;
        const alreadyClosed = ctx.state.sliceDoc(ctx.pos, ctx.pos + closing.length) === closing;
        return {
          label: f.basename,
          detail: target,
          apply: alreadyClosed ? target : target + closing,
        };
      });
      return { from: targetStart, options, validFor: /^[^\[\]<>\s]*$/ };
    }
    return null;
  };
}
