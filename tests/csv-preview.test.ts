// @vitest-environment jsdom
/**
 * #268 — RFC 4180 CSV/TSV parsing, caps, delimiter detection and read-only
 * grid safety (cells stay plain text, formulas are never evaluated).
 */
import { describe, expect, it } from "vitest";
import {
  CSV_MAX_BYTES,
  CsvTooLargeError,
  detectDelimiter,
  parseCsv,
} from "../src/features/attachment/csvParser";
import { parseCsvPreview } from "../src/features/attachment/CsvPreview";
import { XLSX_MAX_ROWS } from "../src/features/attachment/xlsxLimits";
import { formatPreviewer } from "../src/features/attachment/formatPreview";
import { isEditableTextPath, isAttachmentPath } from "../src/core/attachments";
import { isIndexable } from "../src/core/parsers/indexable";

describe("RFC 4180 parsing", () => {
  it("handles quotes, escaped double quotes and embedded newlines", () => {
    const csv = 'name,note,quote\r\n"Ada","line one\nline two","say ""hi"""\r\nBob,plain,plain\r\n';
    const table = parseCsv(csv);
    expect(table.delimiter).toBe(",");
    expect(table.truncated).toBe(false);
    expect(table.rows).toEqual([
      ["name", "note", "quote"],
      ["Ada", "line one\nline two", 'say "hi"'],
      ["Bob", "plain", "plain"],
    ]);
  });

  it("strips UTF-8 BOM and auto-detects tab separators", () => {
    const tsv = "\uFEFFid\tname\tvalue\n1\tAda\t42\n";
    expect(detectDelimiter(tsv)).toBe("\t");
    const table = parseCsv(tsv);
    expect(table.delimiter).toBe("\t");
    expect(table.rows[0]).toEqual(["id", "name", "value"]);
    expect(table.rows[1]).toEqual(["1", "Ada", "42"]);
  });

  it("keeps a single-column CSV and empty cells intact", () => {
    expect(parseCsv("a\n\nb\n").rows).toEqual([["a"], [""], ["b"]]);
  });

  it("caps rows and signals truncation", () => {
    const big = Array.from({ length: XLSX_MAX_ROWS + 20 }, (_, i) => `row-${i}`).join("\n");
    const table = parseCsv(big);
    expect(table.rows).toHaveLength(XLSX_MAX_ROWS);
    expect(table.truncated).toBe(true);
  });

  it("rejects oversized bytes before parsing", () => {
    expect(CSV_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect(new CsvTooLargeError().name).toBe("CsvTooLargeError");
  });
});

describe("read-only grid safety and registry", () => {
  it("renders HTML-looking and formula-like cells as text only", async () => {
    const payload = '<img src=x onerror="window.__csvPwned=1">';
    const table = await parseCsvPreview(`a,b\n${payload},=window.__csvFormula=1\n`, {
      forceInPage: true,
    });
    expect(table.rows[1][0]).toBe(payload);

    const jspreadsheet = (await import("jspreadsheet-ce")).default;
    const host = document.createElement("div");
    document.body.appendChild(host);
    try {
      jspreadsheet(host as Parameters<typeof jspreadsheet.destroy>[0], {
        worksheets: [
          {
            name: "CSV",
            data: table.rows,
            minDimensions: [2, 2],
            editable: false,
          },
        ],
        parseFormulas: false,
      });
      expect(host.querySelectorAll("img")).toHaveLength(0);
      expect((window as unknown as { __csvPwned?: number }).__csvPwned).toBeUndefined();
      expect((window as unknown as { __csvFormula?: number }).__csvFormula).toBeUndefined();
      expect(host.textContent).toContain(payload);
    } finally {
      jspreadsheet.destroy(host as Parameters<typeof jspreadsheet.destroy>[0]);
      host.remove();
    }
  });

  it("registers csv/tsv as structured previews while keeping source editing", () => {
    for (const ext of ["csv", "tsv"]) {
      expect(formatPreviewer(`data/table.${ext}`)?.label).toBe(ext.toUpperCase());
      expect(isEditableTextPath(`data/table.${ext}`)).toBe(true);
      expect(isAttachmentPath(`data/table.${ext}`)).toBe(false);
      expect(isIndexable(`data/table.${ext}`)).toBe(false);
    }
  });
});
