/**
 * R206: GFM table structural editing (Obsidian §17 table editor, 片 A — insert/
 * delete row & column). Pure model: parse a pipe table → {header, aligns, rows},
 * apply a structural op, serialize back to GFM. The command layer (features/
 * editor/tableCommands.ts) finds the cursor's Table range via the vetted R55
 * `findTableRanges` (Lezer Table node, so code fences are excluded) and feeds the
 * raw slice here.
 *
 * CRITICAL — cell tokenization MUST agree with the reading view. Geode renders
 * tables through markdown-it (core/markdown.ts), whose table rule splits cells
 * with `escapedSplit` (split on unescaped `|`, `\|` is a literal pipe, NO
 * code-span exception). We replicate that byte-for-byte so the editor's column
 * model matches what actually renders — the recurring "detector must align with
 * the reading view" discipline (R201/R204/R205). A divergent split would corrupt.
 */

export type TableOp =
  | "insert-row-above"
  | "insert-row-below"
  | "insert-column-left"
  | "insert-column-right"
  | "delete-row"
  | "delete-column"
  // R207 (片 B): duplicate / move / align — pure model rearrangements, no new
  // parse/serialize/detect surface (R206's vetted layer is untouched).
  | "copy-row"
  | "copy-column"
  | "move-row-up"
  | "move-row-down"
  | "move-column-left"
  | "move-column-right"
  | "align-left"
  | "align-right"
  | "align-center";

export type ColumnAlign = "none" | "left" | "right" | "center";

export interface TableModel {
  /** Header cells (trimmed). `header.length` is the authoritative column count. */
  header: string[];
  /** Per-column alignment; `aligns.length === header.length`. */
  aligns: ColumnAlign[];
  /** Body rows, each padded to the column count. A ragged row is never truncated —
   *  an extra cell widens the table (header/aligns padded) so no content is dropped (底线①). */
  rows: string[][];
}

/** Cursor cell. `bodyRow === -1` means the header or delimiter line. */
export interface CellPos {
  col: number;
  bodyRow: number;
}

/**
 * markdown-it's exact table cell tokenizer (lib/rules_block/table.js): split on
 * `|`, where a `\|` is folded to a literal pipe inside the current cell. No
 * code-span exception — this is intentional parity with the renderer.
 */
function escapedSplit(str: string): string[] {
  const result: string[] = [];
  const max = str.length;
  let pos = 0;
  let isEscaped = false;
  let lastPos = 0;
  let current = "";
  let ch = str.charCodeAt(pos);
  while (pos < max) {
    if (ch === 0x7c /* | */) {
      if (!isEscaped) {
        result.push(current + str.slice(lastPos, pos));
        current = "";
        lastPos = pos + 1;
      } else {
        current += str.slice(lastPos, pos - 1);
        lastPos = pos;
      }
    }
    isEscaped = ch === 0x5c /* \ */;
    pos++;
    ch = str.charCodeAt(pos);
  }
  result.push(current + str.slice(lastPos));
  return result;
}

/** Split one table line into trimmed cells, dropping the empty ends from outer pipes. */
function splitRow(line: string): string[] {
  const cells = escapedSplit(line.trim());
  if (cells.length && cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

/** Parse one delimiter cell (`:?-+:?`) into an alignment, or null if not a delimiter. */
function parseAlign(cell: string): ColumnAlign | null {
  const t = cell.trim();
  if (!/^:?-+:?$/.test(t)) return null;
  const left = t.startsWith(":");
  const right = t.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "none";
}

/**
 * True if any `|` sits inside a Geode overlay (wikilink/embed `[[…]]`/`![[…]]`,
 * inline code `` `…` ``, inline math `$…$`). The reading view treats those as
 * atomic (the wikilink pre-pass in markdown.ts removes the pipe before the table
 * rule runs), but our markdown-it-style escapedSplit would split on it — so a
 * cell like `[[Page|Alias]]` would be torn across a column boundary on edit
 * (底线①). We refuse to edit such a table (caller no-ops) rather than corrupt it.
 * This is the table instance of "the editor must agree with the reading view"
 * (R192/R201/R204). Overlay-aware EDITING (preserving these cells) is a follow-on.
 */
function hasOverlayPipe(text: string): boolean {
  const stripped = text
    .replace(/!?\[\[[^\]]*\]\]/g, "") // wikilink / embed
    .replace(/`[^`]*`/g, "") // inline code
    // inline math, aligned with the reading view (markdown.ts:899): open `$` hugs
    // non-ws, close `$` is NOT followed by a digit (so currency `$5 | $10` is plain
    // text, not a pipe-hiding overlay). `\\.` consumes an escaped char atomically and
    // the content class excludes `\` so a `\$` can never be split into `\`+closing-$.
    .replace(/\$(?=\S)(?:\\.|[^$\\\n])*?\$(?!\d)/g, "");
  const pipes = (s: string) => (s.match(/\|/g) || []).length;
  return pipes(text) > pipes(stripped);
}

/** Parse a raw pipe-table slice into a model, or null if it isn't a valid GFM table. */
export function parseTable(text: string): TableModel | null {
  if (hasOverlayPipe(text)) return null; // a pipe inside a wikilink/code/math cell — refuse (don't corrupt)
  const lines = text.split("\n");
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length < 2) return null;
  const header = splitRow(lines[0]);
  const delimCells = splitRow(lines[1]);
  if (header.length === 0 || delimCells.length !== header.length) return null;
  const aligns: ColumnAlign[] = [];
  for (const d of delimCells) {
    const a = parseAlign(d);
    if (a === null) return null;
    aligns.push(a);
  }
  const bodyCells: string[][] = [];
  let ncols = header.length;
  for (let i = 2; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const cells = splitRow(lines[i]);
    ncols = Math.max(ncols, cells.length);
    bodyCells.push(cells);
  }
  // Pad header + aligns to the widest row so a ragged table never DROPS a body
  // cell on edit (底线① — markdown-it ignores extras at render time, but we must
  // not lose them from the source). Short rows are padded with empty cells.
  while (header.length < ncols) header.push("");
  while (aligns.length < ncols) aligns.push("none");
  const rows = bodyCells.map((cells) => {
    const row: string[] = [];
    for (let c = 0; c < ncols; c++) row.push(cells[c] ?? "");
    return row;
  });
  return { header, aligns, rows };
}

const ALIGN_DELIM: Record<ColumnAlign, string> = {
  none: " --- ",
  left: " :-- ",
  right: " --: ",
  center: " :-: ",
};

/**
 * A cell rendered for output: surrounded by single spaces, with any literal `|`
 * re-escaped to `\|`. The model stores UNescaped content (escapedSplit folds
 * `\|`→`|` on parse), so without this an in-cell pipe would reparse as a column
 * break = corruption (底线①).
 */
function renderCell(c: string): string {
  return ` ${c.replace(/\|/g, "\\|")} `;
}

function buildRow(cells: string[]): string {
  return "|" + cells.map(renderCell).join("|") + "|";
}

function buildDelim(aligns: ColumnAlign[]): string {
  return "|" + aligns.map((a) => ALIGN_DELIM[a]).join("|") + "|";
}

/** Offset of cell `col`'s content start within a row built by `buildRow`. */
function cellContentOffsetInRow(cells: string[], col: number): number {
  let off = 1; // leading "|"
  for (let k = 0; k < col; k++) off += renderCell(cells[k]).length + 1; // cell + "|"
  return off + 1; // leading space of cell `col`
}

/**
 * Serialize a model to GFM (single-space-padded cells; delimiter from aligns).
 * No trailing newline. When `focus` is given, `cursorOffset` is the content-start
 * offset of that cell in the produced text (for placing the caret post-edit).
 */
export function serializeTable(model: TableModel, focus?: CellPos): { text: string; cursorOffset: number } {
  const lines: string[] = [buildRow(model.header), buildDelim(model.aligns)];
  for (const r of model.rows) lines.push(buildRow(r));
  const text = lines.join("\n");
  let cursorOffset = 0;
  if (focus) {
    const lineIndex = focus.bodyRow < 0 ? 0 : 2 + focus.bodyRow;
    const safeLine = Math.min(Math.max(lineIndex, 0), lines.length - 1);
    let off = 0;
    for (let i = 0; i < safeLine; i++) off += lines[i].length + 1; // + "\n"
    const cells = focus.bodyRow < 0 ? model.header : model.rows[focus.bodyRow] ?? model.header;
    const col = Math.min(Math.max(focus.col, 0), cells.length - 1);
    cursorOffset = off + cellContentOffsetInRow(cells, col);
  }
  return { text, cursorOffset };
}

/** Locate the cursor cell from an offset relative to the table text. */
export function locateCell(text: string, offset: number): CellPos | null {
  if (offset < 0) return null;
  let lineStart = 0;
  let lineIndex = 0;
  const stop = Math.min(offset, text.length);
  for (let i = 0; i < stop; i++) {
    if (text[i] === "\n") {
      lineIndex++;
      lineStart = i + 1;
    }
  }
  const bodyRow = lineIndex <= 1 ? -1 : lineIndex - 2;
  // count unescaped pipes in [lineStart, offset)
  let col = 0;
  let isEscaped = false;
  for (let i = lineStart; i < stop; i++) {
    const ch = text[i];
    if (ch === "\n") break;
    if (ch === "|" && !isEscaped) col++;
    isEscaped = ch === "\\";
  }
  // a leading pipe doesn't open a new column → don't count it
  let fns = lineStart;
  while (fns < text.length && (text[fns] === " " || text[fns] === "\t")) fns++;
  if (text[fns] === "|") col = Math.max(0, col - 1);
  return { col, bodyRow };
}

function emptyRow(n: number): string[] {
  return Array.from({ length: n }, () => "");
}

function insertColAt(model: TableModel, at: number): TableModel {
  const header = model.header.slice();
  header.splice(at, 0, "");
  const aligns = model.aligns.slice();
  aligns.splice(at, 0, "none");
  const rows = model.rows.map((r) => {
    const nr = r.slice();
    nr.splice(at, 0, "");
    return nr;
  });
  return { header, aligns, rows };
}

/** R207: swap columns `a` and `b` across the header, aligns, and every body row. */
function swapCols(model: TableModel, a: number, b: number): TableModel {
  const swap = <T>(arr: T[]): T[] => {
    const c = arr.slice();
    [c[a], c[b]] = [c[b], c[a]];
    return c;
  };
  return { header: swap(model.header), aligns: swap(model.aligns), rows: model.rows.map(swap) };
}

interface OpResult {
  model: TableModel;
  focus: CellPos;
}

function applyOp(op: TableOp, model: TableModel, pos: CellPos): OpResult | null {
  switch (op) {
    case "insert-row-above": {
      const at = pos.bodyRow < 0 ? 0 : pos.bodyRow;
      const rows = model.rows.slice();
      rows.splice(at, 0, emptyRow(model.header.length));
      return { model: { ...model, rows }, focus: { col: pos.col, bodyRow: at } };
    }
    case "insert-row-below": {
      const at = pos.bodyRow < 0 ? 0 : pos.bodyRow + 1;
      const rows = model.rows.slice();
      rows.splice(at, 0, emptyRow(model.header.length));
      return { model: { ...model, rows }, focus: { col: pos.col, bodyRow: at } };
    }
    case "insert-column-left": {
      const at = pos.col;
      return { model: insertColAt(model, at), focus: { col: at, bodyRow: pos.bodyRow } };
    }
    case "insert-column-right": {
      const at = pos.col + 1;
      return { model: insertColAt(model, at), focus: { col: at, bodyRow: pos.bodyRow } };
    }
    case "delete-row": {
      if (pos.bodyRow < 0) return null; // header/delimiter — nothing to delete
      const rows = model.rows.slice();
      rows.splice(pos.bodyRow, 1);
      const focusBody = rows.length === 0 ? -1 : Math.min(pos.bodyRow, rows.length - 1);
      return { model: { ...model, rows }, focus: { col: pos.col, bodyRow: focusBody } };
    }
    case "delete-column": {
      if (model.header.length <= 1) return null; // never leave 0 columns
      const at = pos.col;
      const header = model.header.slice();
      header.splice(at, 1);
      const aligns = model.aligns.slice();
      aligns.splice(at, 1);
      const rows = model.rows.map((r) => {
        const nr = r.slice();
        nr.splice(at, 1);
        return nr;
      });
      return { model: { header, aligns, rows }, focus: { col: Math.min(at, header.length - 1), bodyRow: pos.bodyRow } };
    }
    case "copy-row": {
      if (pos.bodyRow < 0) return null; // header — nothing to duplicate
      const rows = model.rows.slice();
      rows.splice(pos.bodyRow + 1, 0, model.rows[pos.bodyRow].slice());
      return { model: { ...model, rows }, focus: { col: pos.col, bodyRow: pos.bodyRow + 1 } };
    }
    case "copy-column": {
      const c = pos.col;
      const header = model.header.slice();
      header.splice(c + 1, 0, header[c]);
      const aligns = model.aligns.slice();
      aligns.splice(c + 1, 0, aligns[c]);
      const rows = model.rows.map((r) => {
        const nr = r.slice();
        nr.splice(c + 1, 0, r[c]);
        return nr;
      });
      return { model: { header, aligns, rows }, focus: { col: c + 1, bodyRow: pos.bodyRow } };
    }
    case "move-row-up": {
      if (pos.bodyRow <= 0) return null; // header / first body row — can't move up
      const rows = model.rows.slice();
      [rows[pos.bodyRow - 1], rows[pos.bodyRow]] = [rows[pos.bodyRow], rows[pos.bodyRow - 1]];
      return { model: { ...model, rows }, focus: { col: pos.col, bodyRow: pos.bodyRow - 1 } };
    }
    case "move-row-down": {
      if (pos.bodyRow < 0 || pos.bodyRow >= model.rows.length - 1) return null; // header / last body row
      const rows = model.rows.slice();
      [rows[pos.bodyRow], rows[pos.bodyRow + 1]] = [rows[pos.bodyRow + 1], rows[pos.bodyRow]];
      return { model: { ...model, rows }, focus: { col: pos.col, bodyRow: pos.bodyRow + 1 } };
    }
    case "move-column-left": {
      if (pos.col <= 0) return null;
      return { model: swapCols(model, pos.col, pos.col - 1), focus: { col: pos.col - 1, bodyRow: pos.bodyRow } };
    }
    case "move-column-right": {
      if (pos.col >= model.header.length - 1) return null;
      return { model: swapCols(model, pos.col, pos.col + 1), focus: { col: pos.col + 1, bodyRow: pos.bodyRow } };
    }
    case "align-left":
    case "align-right":
    case "align-center": {
      const align = op.slice("align-".length) as ColumnAlign;
      const aligns = model.aligns.slice();
      aligns[pos.col] = align;
      return { model: { ...model, aligns }, focus: pos };
    }
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

/**
 * Command-layer entry (mirrors applyFormatOp): parse the table slice, locate the
 * cursor cell, apply the op, re-serialize. Returns the new table text + the
 * caret offset within it, or null if the cursor isn't in a valid table or the op
 * is a no-op (delete last column / delete a header "row").
 */
export function applyTableOp(
  op: TableOp,
  tableText: string,
  offset: number,
): { text: string; cursorOffsetInTable: number } | null {
  const model = parseTable(tableText);
  if (!model) return null;
  const raw = locateCell(tableText, offset);
  if (!raw) return null;
  const ncols = model.header.length;
  const pos: CellPos = {
    col: Math.min(Math.max(raw.col, 0), ncols - 1),
    bodyRow: raw.bodyRow < 0 || model.rows.length === 0 ? -1 : Math.min(raw.bodyRow, model.rows.length - 1),
  };
  const result = applyOp(op, model, pos);
  if (!result) return null;
  const ser = serializeTable(result.model, result.focus);
  return { text: ser.text, cursorOffsetInTable: ser.cursorOffset };
}

/* ==================== AsciiDoc `|===` flat tables (issue #393) ====================
 * v1 supports ONLY flat, rectangular, single-line-cell `|===` tables with no
 * `[options="header"]` / other block attributes besides a simple `[cols="..."]`.
 * Anything else (cell specifiers `a|` / `e|` / `2+|`, spans, multi-line cells,
 * blank lines inside the table, ragged rows) makes parseAdocTable return null
 * so every command is a strict no-op — never silently rewrite lossy markup.
 *
 * Unlike GFM, an adoc table has no header/delimiter row: every `|`-line is a
 * body row. Column alignment lives in the `[cols="..."]` attribute above the
 * opener (`<` left, `>` right, `^` center, empty default), so align commands
 * emit/update that attribute while preserving width fractions.
 */

export interface AdocColsAttr {
  /** Everything up to and including the opening quote (or `=` when unquoted). */
  prefix: string;
  /** Closing quote (if any), trailing spaces and `]`. */
  suffix: string;
  /** One spec per column, e.g. `["1", "<", ">2"]`. */
  entries: string[];
}

export interface AdocTableSource {
  indent: string;
  openDelim: string;
  closeDelim: string;
  attrs: string[];
  /** Parsed `[cols]` attribute, or null when the source has none. */
  colsAttr: AdocColsAttr | null;
}

export interface AdocTableModel {
  /** Per-column alignment from `[cols]`; `aligns.length` is the column count. */
  aligns: ColumnAlign[];
  /** Flat body rows, each padded to `aligns.length` cells. */
  rows: string[][];
  /** Source formatting preserved verbatim on serialize. */
  source: AdocTableSource;
}

/** Cursor cell in an adoc table. `row === -1` means an empty (`|===\n|===`) table. */
export interface AdocCellPos {
  col: number;
  row: number;
}

const ADOC_ATTR_LINE_RE = /^[ \t]*\[[^\]\n]*\][ \t]*$/;
const ADOC_COLS_ATTR_RE = /^([ \t]*\[[ \t]*cols[ \t]*=[ \t]*(?:"|')?)([^"'\]\n]*)((?:"|')?[ \t]*\][ \t]*)$/i;
const ADOC_DELIM_RE = /^([ \t]*)(\|={3,})[ \t]*$/;
const ADOC_SPEC_RE = /^[ \t]+(?:[aelmsd]|\d+(?:\.\d+)?\+)$/;
const ADOC_COLS_ENTRY_RE = /^([<^>]?)(\d*)$/;

/** Offsets of unescaped `|` in one line (backslash-parity, so `\|` is literal). */
function unescapedPipeIndices(line: string): number[] {
  const out: number[] = [];
  let backslashes = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "|" && backslashes % 2 === 0) out.push(i);
    backslashes = ch === "\\" ? backslashes + 1 : 0;
  }
  return out;
}

/** Fold `\|` into a literal `|` in parsed cell content. */
function unescapeAdocPipes(s: string): string {
  let out = "";
  let backslashes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      backslashes++;
      out += ch;
      continue;
    }
    if (ch === "|" && backslashes % 2 === 1) {
      out = out.slice(0, out.length - 1) + "|";
      backslashes = 0;
      continue;
    }
    backslashes = 0;
    out += ch;
  }
  return out;
}

function parseColsEntry(entry: string): { align: ColumnAlign; width: string } | null {
  const m = ADOC_COLS_ENTRY_RE.exec(entry);
  if (!m) return null;
  const a = m[1];
  return {
    align: a === "<" ? "left" : a === ">" ? "right" : a === "^" ? "center" : "none",
    width: m[2],
  };
}

/** Split one flat adoc row into trimmed cells, or null for specifiers / garbage. */
function parseAdocRow(line: string): string[] | null {
  const indent = /^[ \t]*/.exec(line)![0];
  const body = line.slice(indent.length);
  if (!body.startsWith("|")) return null;
  const pipes = unescapedPipeIndices(body);
  if (pipes[0] !== 0) return null;
  for (let k = 1; k < pipes.length; k++) {
    // `a|`, `e|`, `2+|`, `2.2+|`, … must be preceded by whitespace; refuse them
    // (and any span/AsciiDoc-cell semantics they introduce).
    if (ADOC_SPEC_RE.test(body.slice(pipes[k - 1] + 1, pipes[k]))) return null;
  }
  const cells: string[] = [];
  for (let k = 0; k < pipes.length; k++) {
    const end = k + 1 < pipes.length ? pipes[k + 1] : body.length;
    cells.push(unescapeAdocPipes(body.slice(pipes[k] + 1, end)).trim());
  }
  return cells;
}

/** Parse a `|===` table slice (with optional `[cols]` attribute lines), or null
 *  when the table falls outside v1's flat-table subset. */
export function parseAdocTable(text: string): AdocTableModel | null {
  const lines = text.split("\n");
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    if (ADOC_DELIM_RE.test(lines[i])) {
      open = i;
      break;
    }
    if (!ADOC_ATTR_LINE_RE.test(lines[i])) return null;
  }
  if (open < 0 || open >= lines.length - 1) return null;
  const openMatch = ADOC_DELIM_RE.exec(lines[open])!;
  const closeMatch = ADOC_DELIM_RE.exec(lines[lines.length - 1]);
  if (!closeMatch || closeMatch[2] !== openMatch[2]) return null;

  const attrs: string[] = [];
  let colsAttr: AdocColsAttr | null = null;
  for (let i = 0; i < open; i++) {
    const m = ADOC_COLS_ATTR_RE.exec(lines[i]);
    if (!m || colsAttr) return null; // `[options="header"]`, duplicate [cols], … → refuse
    const entries = m[2].split(",");
    // A lone bare integer is AsciiDoc's "N equal columns" shorthand, not a width.
    if (entries.length === 1 && /^\d+$/.test(entries[0])) return null;
    if (!entries.every((e) => parseColsEntry(e) !== null)) return null;
    colsAttr = { prefix: m[1], suffix: m[3], entries };
    attrs.push(lines[i]);
  }

  const bodyCells: string[][] = [];
  for (let i = open + 1; i < lines.length - 1; i++) {
    if (lines[i].trim() === "") return null; // blank line implies header semantics
    const cells = parseAdocRow(lines[i]);
    if (!cells) return null;
    bodyCells.push(cells);
  }
  const ncols = colsAttr ? colsAttr.entries.length : (bodyCells[0]?.length ?? 0);
  if (bodyCells.some((cells) => cells.length > ncols || (!colsAttr && cells.length !== ncols))) {
    return null; // ragged rows would be dropped or re-interpreted by Asciidoctor
  }
  const aligns: ColumnAlign[] = colsAttr
    ? colsAttr.entries.map((e) => parseColsEntry(e)!.align)
    : Array.from({ length: ncols }, () => "none" as ColumnAlign);
  const rows = bodyCells.map((cells) => {
    const row: string[] = [];
    for (let c = 0; c < ncols; c++) row.push(cells[c] ?? "");
    return row;
  });
  return {
    aligns,
    rows,
    source: { indent: openMatch[1], openDelim: openMatch[2], closeDelim: closeMatch[2], attrs, colsAttr },
  };
}

function alignToColsChar(align: ColumnAlign): string {
  return align === "left" ? "<" : align === "right" ? ">" : align === "center" ? "^" : "";
}

function setAlignOnColsEntry(entry: string, align: ColumnAlign): string {
  const parsed = parseColsEntry(entry);
  return alignToColsChar(align) + (parsed?.width ?? "");
}

function renderAdocCell(c: string): string {
  return c.replace(/\|/g, "\\|");
}

function buildAdocRow(cells: string[], indent: string): string {
  // No trailing `|`: in AsciiDoc that would open an extra empty cell.
  return indent + "| " + cells.map(renderAdocCell).join(" | ");
}

function buildAdocColsAttr(model: AdocTableModel): string | null {
  const { colsAttr, indent } = model.source;
  if (!colsAttr) {
    if (!model.aligns.some((a) => a !== "none")) return null;
    return indent + '[cols="' + model.aligns.map(alignToColsChar).join(",") + '"]';
  }
  let entries = colsAttr.entries.map((e, i) => setAlignOnColsEntry(e, model.aligns[i] ?? "none"));
  // A lone bare integer is the "N equal columns" shorthand; normalize so a
  // 1-column table keeps its meaning after deleting a column from `[cols="1,2"]`.
  if (entries.length === 1 && /^\d+$/.test(entries[0]) && entries[0] !== "1") entries = ["1"];
  return colsAttr.prefix + entries.join(",") + colsAttr.suffix;
}

/** Serialize an adoc table model to source (no trailing newline). `focus` places
 *  the caret at the content start of the target cell. */
export function serializeAdocTable(
  model: AdocTableModel,
  focus?: AdocCellPos,
): { text: string; cursorOffset: number } {
  const lines: string[] = [];
  const colsLine = buildAdocColsAttr(model);
  if (colsLine !== null) lines.push(colsLine);
  lines.push(model.source.indent + model.source.openDelim);
  for (const r of model.rows) lines.push(buildAdocRow(r, model.source.indent));
  lines.push(model.source.indent + model.source.closeDelim);
  const text = lines.join("\n");
  let cursorOffset = 0;
  if (focus) {
    const openLine = colsLine === null ? 0 : 1;
    const rowIdx = model.rows.length === 0 ? -1 : Math.min(Math.max(focus.row, 0), model.rows.length - 1);
    const lineIndex = rowIdx < 0 ? openLine : openLine + 1 + rowIdx;
    let off = 0;
    for (let i = 0; i < lineIndex; i++) off += lines[i].length + 1;
    const cells = model.rows[rowIdx] ?? [];
    const col = Math.min(Math.max(focus.col, 0), Math.max(0, cells.length - 1));
    let colOff = model.source.indent.length + 2; // `| `
    for (let k = 0; k < col; k++) colOff += renderAdocCell(cells[k] ?? "").length + 3; // ` | `
    cursorOffset = off + colOff;
  }
  return { text, cursorOffset };
}

/** Locate the cursor cell from an offset relative to an adoc table slice. */
export function locateAdocCell(text: string, offset: number): AdocCellPos | null {
  if (offset < 0) return null;
  const model = parseAdocTable(text);
  if (!model) return null;
  const openLine = model.source.attrs.length;
  const closeLine = openLine + 1 + model.rows.length;
  let lineIndex = 0;
  let lineStart = 0;
  const stop = Math.min(offset, text.length);
  for (let i = 0; i < stop; i++) {
    if (text[i] === "\n") {
      lineIndex++;
      lineStart = i + 1;
    }
  }
  if (lineIndex < openLine) return null; // cursor on the [cols] attribute line
  const ncols = model.aligns.length;
  if (lineIndex === openLine) return { col: 0, row: model.rows.length ? 0 : -1 };
  if (lineIndex >= closeLine) return { col: Math.max(0, ncols - 1), row: Math.max(0, model.rows.length - 1) };
  const lineText = text.slice(lineStart).split("\n")[0];
  const rel = Math.max(0, Math.min(stop - lineStart, lineText.length));
  let col = -1; // the leading `|` does not open a cell
  for (const p of unescapedPipeIndices(lineText)) {
    if (p + 1 <= rel) col++;
    else break;
  }
  return {
    col: Math.min(Math.max(col, 0), Math.max(0, ncols - 1)),
    row: Math.min(lineIndex - openLine - 1, model.rows.length - 1),
  };
}

function applyAdocOp(
  op: TableOp,
  model: AdocTableModel,
  pos: AdocCellPos,
): { model: AdocTableModel; focus: AdocCellPos } | null {
  const ncols = model.aligns.length;
  const col = Math.min(Math.max(pos.col, 0), Math.max(0, ncols - 1));
  const row = pos.row;
  const rowOnly = (rows: string[][], focus: AdocCellPos) => ({ model: { ...model, rows }, focus });
  const withCols = (colsAttr: AdocColsAttr | null, aligns: ColumnAlign[], rows: string[][], focus: AdocCellPos) => ({
    model: { ...model, aligns, rows, source: { ...model.source, colsAttr } },
    focus,
  });
  const spliceCols = (at: number, count: number, insert: string[] = []) => {
    const aligns = model.aligns.slice();
    aligns.splice(at, count, ...insert.map(() => "none" as ColumnAlign));
    const entries = model.source.colsAttr?.entries.slice() ?? null;
    entries?.splice(at, count, ...insert);
    const colsAttr = model.source.colsAttr ? { ...model.source.colsAttr, entries: entries! } : null;
    const rows = model.rows.map((r) => {
      const nr = r.slice();
      nr.splice(at, count, ...insert.map(() => ""));
      return nr;
    });
    return { colsAttr, aligns, rows };
  };
  const swapCols = (a: number, b: number) => {
    const swap = <T>(arr: T[]): T[] => {
      const c = arr.slice();
      [c[a], c[b]] = [c[b], c[a]];
      return c;
    };
    const colsAttr = model.source.colsAttr
      ? { ...model.source.colsAttr, entries: swap(model.source.colsAttr.entries) }
      : null;
    return { colsAttr, aligns: swap(model.aligns), rows: model.rows.map(swap) };
  };

  switch (op) {
    case "insert-row-above":
    case "insert-row-below": {
      const at = row < 0 ? 0 : op === "insert-row-above" ? row : row + 1;
      const rows = model.rows.slice();
      rows.splice(at, 0, emptyRow(ncols));
      return rowOnly(rows, { col, row: at });
    }
    case "insert-column-left":
    case "insert-column-right": {
      const at = op === "insert-column-left" ? col : col + 1;
      const next = spliceCols(at, 0, [""]);
      return withCols(next.colsAttr, next.aligns, next.rows, { col: at, row });
    }
    case "delete-row": {
      if (row < 0) return null;
      const rows = model.rows.slice();
      rows.splice(row, 1);
      return rowOnly(rows, { col, row: rows.length === 0 ? -1 : Math.min(row, rows.length - 1) });
    }
    case "delete-column": {
      if (ncols <= 1) return null;
      const next = spliceCols(col, 1);
      return withCols(next.colsAttr, next.aligns, next.rows, { col: Math.min(col, ncols - 2), row });
    }
    case "copy-row": {
      if (row < 0) return null;
      const rows = model.rows.slice();
      rows.splice(row + 1, 0, model.rows[row].slice());
      return rowOnly(rows, { col, row: row + 1 });
    }
    case "copy-column": {
      const aligns = model.aligns.slice();
      aligns.splice(col + 1, 0, aligns[col]);
      const entries = model.source.colsAttr?.entries.slice() ?? null;
      entries?.splice(col + 1, 0, entries[col]);
      const colsAttr = model.source.colsAttr ? { ...model.source.colsAttr, entries: entries! } : null;
      const rows = model.rows.map((r) => {
        const nr = r.slice();
        nr.splice(col + 1, 0, r[col]);
        return nr;
      });
      return withCols(colsAttr, aligns, rows, { col: col + 1, row });
    }
    case "move-row-up": {
      if (row <= 0) return null;
      const rows = model.rows.slice();
      [rows[row - 1], rows[row]] = [rows[row], rows[row - 1]];
      return rowOnly(rows, { col, row: row - 1 });
    }
    case "move-row-down": {
      if (row < 0 || row >= model.rows.length - 1) return null;
      const rows = model.rows.slice();
      [rows[row], rows[row + 1]] = [rows[row + 1], rows[row]];
      return rowOnly(rows, { col, row: row + 1 });
    }
    case "move-column-left":
    case "move-column-right": {
      const other = op === "move-column-left" ? col - 1 : col + 1;
      if (other < 0 || other >= ncols) return null;
      const next = swapCols(col, other);
      return withCols(next.colsAttr, next.aligns, next.rows, { col: other, row });
    }
    case "align-left":
    case "align-right":
    case "align-center": {
      const aligns = model.aligns.slice();
      aligns[col] = op.slice("align-".length) as ColumnAlign;
      return withCols(model.source.colsAttr, aligns, model.rows, { col, row });
    }
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

/** Command-layer entry for adoc tables. Returns null on parse failure (non-flat
 *  table) or no-op so the caller leaves the document byte-identical. */
export function applyAdocTableOp(
  op: TableOp,
  tableText: string,
  offset: number,
): { text: string; cursorOffsetInTable: number } | null {
  const model = parseAdocTable(tableText);
  if (!model) return null;
  const raw = locateAdocCell(tableText, offset);
  if (!raw) return null;
  const result = applyAdocOp(op, model, raw);
  if (!result) return null;
  const ser = serializeAdocTable(result.model, result.focus);
  if (ser.text === tableText) return null;
  return { text: ser.text, cursorOffsetInTable: ser.cursorOffset };
}
