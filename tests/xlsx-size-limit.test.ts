// @vitest-environment jsdom
/**
 * Size-limit regression for the XLSX preview (review F-04).
 *
 * The formula-injection contract lives in `xlsx-safe-grid.test.ts`; this file
 * pins the other half: a workbook that breaks the preview caps must be rejected
 * with an explicit signal instead of growing unbounded in the worker or hanging
 * the main thread. Normal-sized workbooks still parse, and the `!ref` pre-check
 * bails out before the full cell array is materialised.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as XLSX from "xlsx";
import {
  XLSX_MAX_SHEETS,
  XLSX_MAX_ROWS,
  XLSX_MAX_COLS,
  XLSX_MAX_CELLS,
  checkWorkbookLimit,
  checkWorkbookRefs,
  clampDimensions,
  XlsxWorkbookTooLargeError,
} from "@features/attachment/xlsxLimits";

function sheet(rows: number, cols: number): { name: string; data: string[][] } {
  return {
    name: "Sheet1",
    data: Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => `r${r}c${c}`),
    ),
  };
}

describe("xlsx workbook size limits", () => {
  it("accepts a normal-sized workbook", () => {
    const violation = checkWorkbookLimit([sheet(500, 30), sheet(120, 12)]);
    expect(violation).toBeNull();
  });

  it("rejects a sheet over the row cap", () => {
    const violation = checkWorkbookLimit([sheet(XLSX_MAX_ROWS + 1, 1)]);
    expect(violation).toEqual({ kind: "rows", actual: XLSX_MAX_ROWS + 1, limit: XLSX_MAX_ROWS });
  });

  it("rejects a sheet over the column cap", () => {
    const violation = checkWorkbookLimit([sheet(1, XLSX_MAX_COLS + 1)]);
    expect(violation).toEqual({
      kind: "cols",
      actual: XLSX_MAX_COLS + 1,
      limit: XLSX_MAX_COLS,
    });
  });

  it("rejects a sheet over the cell cap even when rows and cols fit", () => {
    // 4,000 rows × 60 cols = 240,000 cells: rows/cols are under their caps, but
    // the total cell count exceeds the 200,000 ceiling.
    const violation = checkWorkbookLimit([sheet(4_000, 60)]);
    expect(violation).toEqual({ kind: "cells", actual: 240_000, limit: XLSX_MAX_CELLS });
  });

  it("rejects a workbook whose sheets add up over the cell cap", () => {
    // 10 sheets × 4,000 rows × 10 cols = 400,000 cells: every sheet alone fits
    // the per-sheet rows/cols caps, but the workbook total exceeds 200,000.
    const sheets = Array.from({ length: XLSX_MAX_SHEETS }, () => sheet(4_000, 10));
    const violation = checkWorkbookLimit(sheets);
    expect(violation).toEqual({ kind: "cells", actual: 400_000, limit: XLSX_MAX_CELLS });
  });

  it("accepts a workbook whose cells total exactly at the cap", () => {
    // 10 sheets × 2,000 rows × 10 cols = 200,000 cells, right at the ceiling.
    const sheets = Array.from({ length: XLSX_MAX_SHEETS }, () => sheet(2_000, 10));
    expect(checkWorkbookLimit(sheets)).toBeNull();
  });

  it("reports a per-sheet rows/cols violation before the workbook cell total", () => {
    // First sheet breaks the row cap; the second sheet alone would already blow
    // the cell total, but the rows violation wins on traversal order.
    const violation = checkWorkbookLimit([
      sheet(XLSX_MAX_ROWS + 1, 1),
      sheet(4_000, 60),
    ]);
    expect(violation).toEqual({
      kind: "rows",
      actual: XLSX_MAX_ROWS + 1,
      limit: XLSX_MAX_ROWS,
    });
  });

  it("rejects too many worksheets", () => {
    const sheets = Array.from({ length: XLSX_MAX_SHEETS + 1 }, () => sheet(1, 1));
    const violation = checkWorkbookLimit(sheets);
    expect(violation).toEqual({
      kind: "sheets",
      actual: XLSX_MAX_SHEETS + 1,
      limit: XLSX_MAX_SHEETS,
    });
  });
});

describe("xlsx !ref pre-check", () => {
  it("parses a range and catches an oversized row count", () => {
    const violation = checkWorkbookRefs([{ name: "Sheet1", ref: "A1:Z5001" }]);
    expect(violation?.kind).toBe("rows");
    expect(violation?.actual).toBe(5001);
  });

  it("catches an oversized column count from a range", () => {
    const violation = checkWorkbookRefs([{ name: "Sheet1", ref: "A1:ZZ20" }]);
    expect(violation?.kind).toBe("cols");
    expect(violation?.actual).toBe(702);
  });

  it("ignores a missing or malformed range", () => {
    expect(checkWorkbookRefs([{ name: "Sheet1", ref: undefined }])).toBeNull();
    expect(checkWorkbookRefs([{ name: "Sheet1", ref: "not-a-range" }])).toBeNull();
  });

  it("rejects a workbook whose ref ranges add up over the cell cap", () => {
    // 10 ranges × 4,000 rows × 10 cols = 400,000 cells across the workbook.
    const refs = Array.from({ length: XLSX_MAX_SHEETS }, () => ({
      name: "Sheet1",
      ref: "A1:J4000",
    }));
    const violation = checkWorkbookRefs(refs);
    expect(violation).toEqual({ kind: "cells", actual: 400_000, limit: XLSX_MAX_CELLS });
  });

  it("accepts ref ranges totalling exactly at the cell cap", () => {
    // 10 ranges × 2,000 rows × 10 cols = 200,000 cells, right at the ceiling.
    const refs = Array.from({ length: XLSX_MAX_SHEETS }, () => ({
      name: "Sheet1",
      ref: "A1:J2000",
    }));
    expect(checkWorkbookRefs(refs)).toBeNull();
  });

  it("reports a ref row/cols violation before the accumulated cell total", () => {
    // First range breaks the row cap; the second range alone would already blow
    // the cell total, but the rows violation wins on traversal order.
    const violation = checkWorkbookRefs([
      { name: "Sheet1", ref: "A1:A5001" },
      { name: "Sheet2", ref: "A1:BH4000" },
    ]);
    expect(violation?.kind).toBe("rows");
    expect(violation?.actual).toBe(5001);
  });
});

describe("xlsx grid dimension clamp", () => {
  it("never exceeds the row/column caps", () => {
    expect(clampDimensions(999_999, 999_999)).toEqual([XLSX_MAX_COLS, XLSX_MAX_ROWS]);
  });

  it("floors a non-positive size at 1", () => {
    expect(clampDimensions(0, 0)).toEqual([1, 1]);
  });

  it("keeps the [columns, rows] tuple order", () => {
    expect(clampDimensions(3, 4)).toEqual([4, 3]);
  });
});

describe("xlsx too-large error", () => {
  it("carries the violating cap", () => {
    const err = new XlsxWorkbookTooLargeError({
      kind: "cells",
      actual: 200_001,
      limit: XLSX_MAX_CELLS,
    });
    expect(err.name).toBe("XlsxWorkbookTooLargeError");
    expect(err.violation).toEqual({ kind: "cells", actual: 200_001, limit: XLSX_MAX_CELLS });
    expect(err.message).toContain("cells 200001 > 200000");
  });
});

interface WorkerRequest {
  id: number;
  bytes: Uint8Array;
}

interface WorkerReply {
  id: number;
  sheets?: unknown[];
  error?: string;
  errorCode?: "workbook_too_large";
  violation?: { kind: string; actual: number; limit: number };
}

function writeWorkbook(aoa: unknown[][]): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  return new Uint8Array(out);
}

describe("xlsx worker handler size guard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("replies with workbook_too_large instead of hanging on an oversized workbook", async () => {
    const replies: WorkerReply[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkerRequest>) => void) | null,
      postMessage: (msg: WorkerReply) => {
        replies.push(msg);
      },
    };
    vi.stubGlobal("self", scope);
    await import("@features/attachment/xlsx.worker");
    expect(scope.onmessage).toBeTypeOf("function");

    const oversized = Array.from({ length: XLSX_MAX_ROWS + 1 }, (_, i) => [`r${i}`]);
    scope.onmessage?.({ data: { id: 1, bytes: writeWorkbook(oversized) } } as MessageEvent<WorkerRequest>);

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0].errorCode).toBe("workbook_too_large");
    expect(replies[0].violation?.kind).toBe("rows");
    expect(replies[0].sheets).toBeUndefined();
  });

  it("still parses a small workbook through the real worker handler", async () => {
    const replies: WorkerReply[] = [];
    const scope = {
      onmessage: null as ((event: MessageEvent<WorkerRequest>) => void) | null,
      postMessage: (msg: WorkerReply) => {
        replies.push(msg);
      },
    };
    vi.stubGlobal("self", scope);
    await import("@features/attachment/xlsx.worker");

    scope.onmessage?.({
      data: { id: 2, bytes: writeWorkbook([["a", "b"], ["c", "d"]]) },
    } as MessageEvent<WorkerRequest>);

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0].errorCode).toBeUndefined();
    expect(replies[0].sheets).toHaveLength(1);
    const sheet = replies[0].sheets?.[0] as { data: string[][] };
    expect(sheet.data).toEqual([["a", "b"], ["c", "d"]]);
  });
});
