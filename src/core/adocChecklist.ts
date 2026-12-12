/**
 * A7: AsciiDoc interactive checklist — pure scanner + line toggle + reading-view
 * DOM hydration.
 *
 * This is the `.adoc` counterpart of the Markdown task-list pipeline. The scanner
 * is a hand-written line state machine (AsciiDoc has no Lezer tree here), so
 * line numbers always index the SOURCE file directly — never a DOM node position.
 *
 * Scope:
 *  - bullet list lines whose text starts with a `[ ]` / `[x]` / `[X]` / `[*]`
 *    checkbox marker; markers recognized: `*`, `-`, `.`, `+`.
 *  - lines inside verbatim fences (`----`, `....`, `++++`, `$$$$`), block
 *    comments (`////`) and `//` line comments are never treated as tasks.
 *
 * The Markdown checklist pipeline (`core/markdown.ts`, `features/editor/preview.ts`)
 * is untouched: this module only feeds the `.adoc` reading view.
 */

/** One checklist item located in the source document. */
export interface AdocChecklistItem {
  /** 0-based source line number (indices into the raw file, LF/CRLF safe). */
  line: number;
  /** Leading whitespace before the list marker, preserved verbatim. */
  indent: string;
  /** List marker character: `*` / `-` / `.` / `+`. */
  marker: "*" | "-" | "." | "+";
  /** True when the box is marked done (`x`, `X` or `*`). */
  checked: boolean;
  /** Label text after the `[x]` marker (leading/trailing space trimmed). */
  text: string;
}

/** Verbatim fence opener/closer, mirroring the adoc language scanner. */
const CODE_FENCE_RE = /^(-{4,}|\.{4,}|\+{4,}|\${4})\s*$/;
/** Block comment fence: a line that is exactly `////` (plus trailing spaces). */
const BLOCK_COMMENT_FENCE_RE = /^\/\/\/\/\s*$/;

/**
 * List line with a checkbox prefix:
 *   `  * [ ] write tests`
 *   `  - [x] done`
 *   `. [X] capital done`
 *   `+ [*] star-marked`
 * Group 1 = indent, 2 = marker, 3 = bracket mark, 4 = rest of line.
 */
const CHECKLIST_LINE_RE = /^(\s*)([-*+.])\s+\[([^\]])\]\s*(.*)$/;

/** Inner toggle regex: capture everything before the bracket mark and after it. */
const TOGGLE_RE = /^(\s*[-*+.]\s+\[)([^\]])(\].*)$/;

interface ScanState {
  inCode: boolean;
  fence: string;
  inComment: boolean;
}

function initialState(): ScanState {
  return { inCode: false, fence: "", inComment: false };
}

/** Classify a bracket mark: `x`/`X`/`*` are done, everything else open. */
function isCheckedMark(mark: string): boolean {
  return mark === "x" || mark === "X" || mark === "*";
}

/**
 * Scan one AsciiDoc source string for checklist list items.
 *
 * Pure: returns items in source order; the input string is never modified.
 * Lines inside code/example/passthrough fences, block comments and line
 * comments are skipped so a `[ ]` typed in a code block is not mistaken for a
 * task. Degenerate input (unclosed fence, empty string) degrades to an empty
 * array rather than throwing.
 */
export function parseAdocChecklist(content: string): AdocChecklistItem[] {
  const items: AdocChecklistItem[] = [];
  if (content === "") return items;
  const lines = content.split("\n");
  let state = initialState();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Inside a block comment: swallow until the closing `////` fence.
    if (state.inComment) {
      if (BLOCK_COMMENT_FENCE_RE.test(line)) state.inComment = false;
      continue;
    }

    // Inside a verbatim block: only the matching fence closes it.
    if (state.inCode) {
      const fence = CODE_FENCE_RE.exec(line);
      if (fence && fence[1] === state.fence) {
        state.inCode = false;
        state.fence = "";
      }
      continue;
    }

    if (BLOCK_COMMENT_FENCE_RE.test(line)) {
      state.inComment = true;
      continue;
    }

    const fence = CODE_FENCE_RE.exec(line);
    if (fence) {
      state.inCode = true;
      state.fence = fence[1];
      continue;
    }

    // `//` at column 0 is a line comment (the `////` fence was handled above).
    if (line.startsWith("//")) continue;

    const m = CHECKLIST_LINE_RE.exec(line);
    if (!m) continue;
    const [, indent, marker, mark, rest] = m;
    items.push({
      line: i,
      indent,
      marker: marker as AdocChecklistItem["marker"],
      checked: isCheckedMark(mark),
      text: rest.trim(),
    });
  }

  return items;
}

/**
 * Toggle the checkbox on a given 0-based source line.
 *
 * Returns the whole rewritten source string, or `null` when the line does not
 * exist or is not a checklist line. The indent, marker and everything after the
 * bracket are preserved byte-for-byte. Done (`x`/`X`/`*`) → open `[ ]`; any
 * other open mark → done `[x]`.
 */
export function toggleAdocChecklistLine(source: string, line: number): string | null {
  const lines = source.split("\n");
  if (line < 0 || line >= lines.length) return null;
  const raw = lines[line];
  // Keep a trailing CR out of the regex (`.` does not match \r) and re-attach it.
  const cr = raw.endsWith("\r") ? "\r" : "";
  const current = cr ? raw.slice(0, -1) : raw;
  const m = TOGGLE_RE.exec(current);
  if (!m) return null;
  const [, pre, mark, post] = m;
  const nextMark = isCheckedMark(mark) ? " " : "x";
  lines[line] = pre + nextMark + post + cr;
  return lines.join("\n");
}

/* ------------------------- reading-view DOM hydration --------------------- */

/** Leading checkbox prefix of a text node, e.g. `[ ] ` / `[x] `. */
const LEADING_PREFIX_RE = /^(\s*)\[( |x|X|\*)\]\s*/;

/**
 * Post-render DOM pass for the `.adoc` reading view: Asciidoctor keeps the
 * `[ ]` / `[x]` prefix as plain list text. For each source-ordered scanner
 * item, the matching candidate `<li>` (first in DOM order whose leading text
 * starts with a checkbox prefix) gets a real `<input class="task-checkbox"
 * data-line="…">` prepended, mirroring the Markdown task-list markup.
 *
 * Only `.adoc` previews call this; Markdown checkboxes are already emitted as
 * inputs by the markdown-it rule and are untouched here.
 */
export function hydrateAdocChecklists(root: HTMLElement, items: AdocChecklistItem[]): void {
  if (items.length === 0) return;
  const lis = Array.from(root.querySelectorAll("li"));
  let itemIndex = 0;

  for (const li of lis) {
    if (itemIndex >= items.length) break;
    const leadingText = leadingTextNode(li);
    if (!leadingText) continue;
    const prefix = LEADING_PREFIX_RE.exec(leadingText.nodeValue ?? "");
    if (!prefix) continue;

    const item = items[itemIndex++];
    // Strip the checkbox prefix from the leading text node (keep any text that
    // followed it; an emptied text node is removed below).
    const after = leadingText.nodeValue!.slice(prefix[0].length);
    if (after === "") {
      li.removeChild(leadingText);
    } else {
      leadingText.nodeValue = after;
    }

    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "task-checkbox";
    input.dataset.line = String(item.line);
    if (item.checked) input.checked = true;
    li.classList.add("task-list-item");
    if (item.checked) li.classList.add("is-checked");
    li.insertBefore(input, li.firstChild);
  }
}

/**
 * Return the first non-whitespace text node under `li`, or null when the li
 * starts with an element (link/strong…) rather than literal checkbox text.
 * Whitespace-only text nodes between the li and the first text are skipped.
 */
function leadingTextNode(li: HTMLElement): Text | null {
  for (const child of Array.from(li.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const value = child.nodeValue ?? "";
      if (value.trim() === "") continue;
      return child as Text;
    }
    // An element before any text means the checkbox prefix cannot be a bare
    // text prefix; leave the li alone.
    return null;
  }
  return null;
}
