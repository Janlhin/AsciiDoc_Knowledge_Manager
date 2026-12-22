/**
 * Hard size caps for the XLSX preview (review F-04).
 *
 * Before this change the SheetJS worker and the jspreadsheet grid accepted any
 * workbook: a file with tens of thousands of rows could balloon the worker's
 * memory and hang the main thread once its grid was mounted. These constants
 * are the single source of truth for both ends of the wire; the worker rejects
 * an oversized workbook with an explicit error, and the preview re-checks the
 * payload defensively before handing it to jspreadsheet.
 *
 * Why these numbers:
 *  - `MAX_ROWS = 5_000`: jspreadsheet builds a DOM row per row. A personal-vault
 *    spreadsheet rarely needs more than a few thousand rows; 5,000 leaves
 *    headroom while keeping main-thread layout bounded.
 *  - `MAX_COLS = 100`: ordinary tables stay under ~30 columns; 100 covers wide
 *    ledgers and rejects pathological 16k-column dumps.
 *  - `MAX_CELLS = 200_000`: total cell cap for the whole workbook — the cells
 *    of every sheet added together; rows and columns are capped per sheet
 *    (see above). This ceiling bounds the serialized payload, the DOM cell
 *    count, and memory during the array-of-arrays step.
 *  - `MAX_SHEETS = 10`: covers multi-sheet ledgers; guards against workbooks
 *    with hundreds of empty sheets.
 *
 * A normal workbook — say 500 rows × 30 columns across 10 sheets — holds
 * 150,000 cells, comfortably under every cap above.
 */

export const XLSX_MAX_SHEETS = 10;
export const XLSX_MAX_ROWS = 5_000;
export const XLSX_MAX_COLS = 100;
export const XLSX_MAX_CELLS = 200_000;

/** Which cap a workbook broke, with the offending value and the limit. */
export interface XlsxSizeViolation {
  kind: "sheets" | "rows" | "cols" | "cells";
  actual: number;
  limit: number;
}

export interface XlsxSheetPayload {
  name: string;
  data: string[][];
}

/** Rows, widest column count, and total cell count of one converted sheet. */
export interface XlsxSheetSize {
  rows: number;
  cols: number;
  cells: number;
}

export function measureSheet(data: string[][]): XlsxSheetSize {
  let rows = 0;
  let cols = 0;
  let cells = 0;
  for (const row of data) {
    rows += 1;
    cols = Math.max(cols, row.length);
    cells += row.length;
  }
  return { rows, cols, cells };
}

/** Per-sheet row/column caps; the workbook-wide cell total is rolled up by the callers. */
function rowColViolation(size: XlsxSheetSize): XlsxSizeViolation | null {
  if (size.rows > XLSX_MAX_ROWS) {
    return { kind: "rows", actual: size.rows, limit: XLSX_MAX_ROWS };
  }
  if (size.cols > XLSX_MAX_COLS) {
    return { kind: "cols", actual: size.cols, limit: XLSX_MAX_COLS };
  }
  return null;
}

/**
 * Authoritative check over already-converted sheet payloads. Returns the first
 * broken cap, or `null` when the workbook fits the preview limits. Cells are
 * counted across the whole workbook: the per-sheet rows/cols caps are checked
 * in traversal order, and the cells of every sheet roll up into one total that
 * is reported in the `actual` field.
 */
export function checkWorkbookLimit(sheets: XlsxSheetPayload[]): XlsxSizeViolation | null {
  if (sheets.length > XLSX_MAX_SHEETS) {
    return { kind: "sheets", actual: sheets.length, limit: XLSX_MAX_SHEETS };
  }
  let workbookCells = 0;
  for (const sheet of sheets) {
    const size = measureSheet(sheet.data);
    const violation = rowColViolation(size);
    if (violation) return violation;
    workbookCells += size.cells;
  }
  if (workbookCells > XLSX_MAX_CELLS) {
    return { kind: "cells", actual: workbookCells, limit: XLSX_MAX_CELLS };
  }
  return null;
}

/**
 * Cheap pre-check from a SheetJS `!ref` range (e.g. `"A1:Z50000"`) run before
 * the array-of-arrays conversion, so an oversized workbook can bail out early
 * instead of materialising its full cell array. Cells are accumulated across
 * every sheet; a missing or malformed range skips that sheet, and the
 * post-conversion check remains the authoritative gate.
 */
export function checkWorkbookRefs(
  sheets: { name: string; ref: string | undefined }[],
): XlsxSizeViolation | null {
  if (sheets.length > XLSX_MAX_SHEETS) {
    return { kind: "sheets", actual: sheets.length, limit: XLSX_MAX_SHEETS };
  }
  let workbookCells = 0;
  for (const sheet of sheets) {
    const size = parseRef(sheet.ref);
    if (size === null) continue;
    const violation = rowColViolation(size);
    if (violation) return violation;
    workbookCells += size.cells;
  }
  if (workbookCells > XLSX_MAX_CELLS) {
    return { kind: "cells", actual: workbookCells, limit: XLSX_MAX_CELLS };
  }
  return null;
}

/**
 * Clamp a worksheet's declared `minDimensions` to the caps, so jspreadsheet can
 * never allocate a grid wider or taller than the preview limits. The tuple is
 * `[columns, rows]`, matching the library's own order.
 */
export function clampDimensions(rows: number, cols: number): [number, number] {
  const safeRows = Math.min(Math.max(rows, 1), XLSX_MAX_ROWS);
  const safeCols = Math.min(Math.max(cols, 1), XLSX_MAX_COLS);
  return [safeCols, safeRows];
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (const ch of letters) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx;
}

function parseRef(ref: string | undefined): XlsxSheetSize | null {
  if (!ref) return null;
  const parts = ref.split(":");
  if (parts.length === 0) return null;
  const endMatch = /^([A-Z]+)([0-9]+)$/.exec(parts[parts.length - 1]);
  if (!endMatch) return null;
  const startMatch =
    parts.length > 1 ? /^([A-Z]+)([0-9]+)$/.exec(parts[0]) : null;
  const endCol = colLettersToIndex(endMatch[1]);
  const endRow = Number(endMatch[2]);
  const startCol = startMatch ? colLettersToIndex(startMatch[1]) : 1;
  const startRow = startMatch ? Number(startMatch[2]) : 1;
  const rows = Math.max(endRow - startRow + 1, 0);
  const cols = Math.max(endCol - startCol + 1, 0);
  return { rows, cols, cells: rows * cols };
}

/** Thrown when a workbook breaks one of the preview size caps. */
export class XlsxWorkbookTooLargeError extends Error {
  readonly violation: XlsxSizeViolation;

  constructor(violation: XlsxSizeViolation) {
    super(`xlsx workbook too large: ${violation.kind} ${violation.actual} > ${violation.limit}`);
    this.name = "XlsxWorkbookTooLargeError";
    this.violation = violation;
  }
}
