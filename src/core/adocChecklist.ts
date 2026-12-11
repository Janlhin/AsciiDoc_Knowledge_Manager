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
  /**
   * True when the enclosing list block carries the `%interactive` option
   * (or `options="interactive"`). Only such items become clickable
   * checkboxes in the reading view and source-mode widget; plain `[ ]`
   * lines without the option stay inert text.
   */
  interactive: boolean;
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

/** A block-attribute line, e.g. `[%interactive]` or `[options="interactive"]`. */
const ATTR_BLOCK_RE = /^\[(.*)\]\s*$/;
/** `options="interactive"` / `options='interactive'` / `options=interactive`. */
const OPTIONS_RE = /^options\s*=\s*(?:"([^"]*)"|'([^']*)'|([^,\s]+))$/;

/** Split a bracket attribute list on commas, leaving commas inside quotes intact. */
function splitAttrList(inner: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (const ch of inner) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "") parts.push(cur);
  return parts;
}

/**
 * Does this block-attribute line declare the `interactive` option?
 * Recognizes the bare `%interactive` shorthand and an `options` entry that
 * lists `interactive` (quoted or bare, mixed with other comma-separated
 * options). Any other attribute line returns false.
 */
export function lineDeclaresInteractive(line: string): boolean {
  const m = ATTR_BLOCK_RE.exec(line.trim());
  if (!m) return false;
  for (const attr of splitAttrList(m[1])) {
    const token = attr.trim();
    if (token === "%interactive" || token === "interactive") return true;
    const opt = OPTIONS_RE.exec(token);
    if (opt) {
      const value = opt[1] ?? opt[2] ?? opt[3] ?? "";
      if (value.split(",").map((s) => s.trim()).includes("interactive")) return true;
    }
  }
  return false;
}

interface ScanState {
  inCode: boolean;
  fence: string;
  inComment: boolean;
  /** Attribute line declaring `%interactive` seen, awaiting the list block. */
  pendingInteractive: boolean;
  /** Currently inside an `%interactive` list block (covers nested levels). */
  listInteractive: boolean;
}

function initialState(): ScanState {
  return { inCode: false, fence: "", inComment: false, pendingInteractive: false, listInteractive: false };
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

    // A blank line closes any open list block. The pending attribute survives
    // the blank (tolerant parsing allows a blank between the attribute line and
    // the first list item); it is dropped only when a non-list prose line appears.
    if (line.trim() === "") {
      state.listInteractive = false;
      continue;
    }

    // Block attribute line declaring `%interactive` — remember it for the list
    // block that follows (possibly after one blank line).
    if (lineDeclaresInteractive(line)) {
      state.pendingInteractive = true;
      continue;
    }

    const m = CHECKLIST_LINE_RE.exec(line);
    if (m) {
      const interactive = state.pendingInteractive || state.listInteractive;
      if (interactive) state.listInteractive = true;
      const [, indent, marker, mark, rest] = m;
      items.push({
        line: i,
        indent,
        marker: marker as AdocChecklistItem["marker"],
        checked: isCheckedMark(mark),
        text: rest.trim(),
        interactive,
      });
      continue;
    }

    // A plain list item (marker, no checkbox) keeps an open list block alive so
    // nested continuation lines inherit the gate. Any other prose line ends the
    // block: a later list no longer inherits a stale attribute.
    const plainListItem = /^\s*[-*+.]\s+\S/.test(line);
    if (!plainListItem) {
      state.pendingInteractive = false;
      state.listInteractive = false;
    }
  }

  return items;
}

/**
 * The single-character transaction change that flips the bracket mark on one
 * checklist line. Line-local and undoable: it never rewrites the whole doc.
 */
export interface AdocChecklistToggle {
  /** Source offset of the bracket mark character to replace. */
  from: number;
  /** Offset just past the mark character. */
  to: number;
  /** Replacement: `x` when opening, space when closing. */
  insert: string;
}

/**
 * Pure: build the toggle change for the checklist mark on `line` (0-based).
 *
 * Returns `null` when the line does not exist or is not a checklist line. The
 * change spans only the single bracket character, so a CodeMirror transaction
 * built from it stays line-local and undoable — never a whole-document
 * `setText`. Done (`x`/`X`/`*`) → open `[ ]`; any other open mark → done `[x]`.
 */
export function planAdocChecklistToggle(source: string, line: number): AdocChecklistToggle | null {
  const lines = source.split("\n");
  if (line < 0 || line >= lines.length) return null;
  const raw = lines[line];
  // Keep a trailing CR out of the regex (`.` does not match \r); it stays put
  // outside the replaced span, so no re-attachment is needed here.
  const cr = raw.endsWith("\r") ? "\r" : "";
  const current = cr ? raw.slice(0, -1) : raw;
  const m = TOGGLE_RE.exec(current);
  if (!m) return null;
  const [, pre, mark] = m;
  const nextMark = isCheckedMark(mark) ? " " : "x";
  let lineStart = 0;
  for (let i = 0; i < line; i++) lineStart += lines[i].length + 1;
  const markOffset = lineStart + pre.length;
  return { from: markOffset, to: markOffset + 1, insert: nextMark };
}

/**
 * Toggle the checkbox on a given 0-based source line.
 *
 * Returns the whole rewritten source string, or `null` when the line does not
 * exist or is not a checklist line. The indent, marker and everything after the
 * bracket are preserved byte-for-byte. Done (`x`/`X`/`*`) → open `[ ]`; any
 * other open mark → done `[x]`.
 */
export function toggleAdocChecklistLine(source: string, line: number, expectedSourceText?: string): string | null {
  if (expectedSourceText !== undefined && source.split("\n")[line] !== expectedSourceText) return null;
  const plan = planAdocChecklistToggle(source, line);
  if (!plan) return null;
  return source.slice(0, plan.from) + plan.insert + source.slice(plan.to);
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
export interface ChecklistMarker { id: string; line: number; sourceText: string }

/** Mark only root-buffer items, before include expansion. IDs are per render. */
export function markChecklistSource(source: string): { source: string; markers: ChecklistMarker[] } {
  const lines = source.split("\n");
  const nonce = crypto.randomUUID();
  const markers = parseAdocChecklist(source).filter(i => i.interactive).map(item => ({
    id: `adkm-task-${nonce}-${item.line}`, line: item.line, sourceText: lines[item.line],
  }));
  for (const marker of markers) {
    lines[marker.line] = lines[marker.line].replace(/^(\s*[-*+.]\s+\[[^\]]\]\s*)/, `$1[[${marker.id}]] `);
  }
  return { source: lines.join("\n"), markers };
}

export function hydrateAdocChecklists(root: HTMLElement, items: AdocChecklistItem[], markers?: ChecklistMarker[]): void {
  if (markers !== undefined) {
    for (const marker of markers) {
      const anchor = root.querySelector(`[id="${marker.id}"]`);
      const li = anchor?.closest("li");
      const item = items.find(i => i.line === marker.line && i.interactive);
      if (!li || !item || li.querySelector("input.task-checkbox")) continue;
      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "task-checkbox";
      input.dataset.line = String(marker.line);
      input.dataset.sourceText = marker.sourceText;
      input.checked = item.checked;
      li.classList.add("task-list-item");
      li.classList.toggle("is-checked", item.checked);
      li.insertBefore(input, li.firstChild);
      anchor?.remove();
    }
    return;
  }
  // Gate: only list blocks declared `%interactive` get real checkboxes. Items
  // scanned without the option stay plain text in the reading view.
  const interactive = items.filter((i) => i.interactive);
  if (interactive.length === 0) return;
  const lis = Array.from(root.querySelectorAll("li"));
  let itemIndex = 0;

  for (const li of lis) {
    if (itemIndex >= interactive.length) break;
    const leadingText = leadingTextNode(li);
    if (!leadingText) continue;
    const prefix = LEADING_PREFIX_RE.exec(leadingText.nodeValue ?? "");
    if (!prefix) continue;

    const item = interactive[itemIndex++];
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
