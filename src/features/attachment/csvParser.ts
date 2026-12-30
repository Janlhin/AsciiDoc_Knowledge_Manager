/**
 * RFC 4180 CSV / TSV parser for the read-only table preview (issue #268).
 *
 * Pure and DOM-free so the same code runs inside `csv.worker.ts`, the in-page
 * fallback, and unit tests. Handles quoted fields, escaped `""`, embedded
 * newlines, UTF-8 BOM, and automatic `,` / `\t` detection. Size caps come from
 * the shared `xlsxLimits.ts` constants so an enormous file cannot exhaust the
 * worker or flood the jspreadsheet grid with DOM rows.
 */
import { XLSX_MAX_CELLS, XLSX_MAX_COLS, XLSX_MAX_ROWS } from "./xlsxLimits";

export type CsvDelimiter = "," | "\t";

export interface CsvTable {
  rows: string[][];
  delimiter: CsvDelimiter;
  /** True when row / column / cell caps truncated the preview. */
  truncated: boolean;
}

/** Byte ceiling matching the subtitle preview / ODT preview guard (5 MB). */
export const CSV_MAX_BYTES = 5 * 1024 * 1024;

/** Thrown when the source exceeds the byte ceiling before parsing begins. */
export class CsvTooLargeError extends Error {
  constructor() {
    super(`csv exceeds ${CSV_MAX_BYTES} bytes`);
    this.name = "CsvTooLargeError";
  }
}

/** Detect the dominant unquoted delimiter (`,` vs `\t`) from a sample. */
export function detectDelimiter(text: string): CsvDelimiter {
  const sample = text.slice(0, 16_384);
  let commas = 0;
  let tabs = 0;
  let inQuotes = false;
  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i];
    if (ch === '"') {
      if (inQuotes && sample[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ",") commas++;
      else if (ch === "\t") tabs++;
      else if (ch === "\n" && (commas > 0 || tabs > 0)) break;
    }
  }
  return tabs > commas ? "\t" : ",";
}

/**
 * Parse RFC 4180 text into plain string rows. Never interprets formulas, HTML,
 * or anything else — cells are raw text for `textContent` rendering.
 */
export function parseCsv(
  text: string,
  options: { delimiter?: CsvDelimiter } = {},
): CsvTable {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const delimiter = options.delimiter ?? detectDelimiter(clean);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let cells = 0;
  let truncated = false;

  const pushRow = (): void => {
    if (row.length >= XLSX_MAX_COLS) {
      truncated = true;
    } else {
      row.push(field);
    }
    if (rows.length < XLSX_MAX_ROWS) {
      rows.push(row);
    } else {
      truncated = true;
    }
    row = [];
    field = "";
  };

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      cells++;
      if (cells >= XLSX_MAX_CELLS) {
        truncated = true;
        break;
      }
      if (row.length >= XLSX_MAX_COLS) truncated = true;
      else row.push(field);
      field = "";
      continue;
    }
    if (ch === "\n") {
      cells++;
      if (cells >= XLSX_MAX_CELLS) {
        truncated = true;
        break;
      }
      pushRow();
      if (rows.length >= XLSX_MAX_ROWS) {
        if (i + 1 < clean.length) truncated = true;
        break;
      }
      continue;
    }
    field += ch;
  }

  if (!truncated && (field !== "" || row.length > 0)) {
    cells++;
    if (cells < XLSX_MAX_CELLS) pushRow();
    else truncated = true;
  }
  if (inQuotes) truncated = true;

  return { rows, delimiter, truncated };
}
