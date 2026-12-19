/**
 * P1-2: XLSX parsing worker.
 *
 * SheetJS `read()` + `sheet_to_json()` turn OOXML into plain cell arrays; that
 * is CPU-bound and can be large. The grid itself (jspreadsheet-ce) must stay on
 * the main thread because it owns DOM. This worker returns only serialisable
 * `{ name, data }` sheet objects — a grid-agnostic shape the caller maps to the
 * editor's own format.
 *
 * Size guard (review F-04): every workbook is checked twice against the caps in
 * `xlsxLimits.ts` — first cheaply from each sheet's `!ref` range before the
 * array-of-arrays conversion, then authoritatively over the converted payload.
 * An oversized workbook replies with an explicit `workbook_too_large` signal
 * instead of growing unbounded and hanging the worker.
 */
import {
  checkWorkbookLimit,
  checkWorkbookRefs,
  type XlsxSizeViolation,
} from "./xlsxLimits";

interface ParseRequest {
  id: number;
  bytes: Uint8Array;
}

interface ParseResponse {
  id: number;
  sheets?: unknown[];
  error?: string;
  /** Set when the workbook breaks a preview size cap (F-04). */
  errorCode?: "workbook_too_large";
  /** Which cap was broken, carried alongside `errorCode` above. */
  violation?: XlsxSizeViolation;
  computeMs?: number;
}

interface SheetData {
  name: string;
  /** Plain rows of primitive cell values; no HTML, no editor-specific shape. */
  data: string[][];
}

function aoaToSheet(name: string, aoa: unknown[][]): SheetData {
  // Keep cells as text. jspreadsheet renders values with textContent by
  // default; nothing here is ever interpreted as HTML.
  return {
    name,
    data: aoa.map((row) => row.map((v) => (v == null ? "" : String(v)))),
  };
}

let modulePromise: Promise<typeof import("xlsx")> | null = null;
function loadXlsx() {
  if (!modulePromise) {
    modulePromise = import("xlsx").catch((err: unknown) => {
      modulePromise = null;
      throw err;
    });
  }
  return modulePromise;
}

const ctx = self as unknown as {
  postMessage(message: ParseResponse): void;
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null;
};

function tooLargeMessage(violation: XlsxSizeViolation): string {
  return `Workbook exceeds preview limits (${violation.kind}: ${violation.actual} > ${violation.limit})`;
}

ctx.onmessage = (event) => {
  const { id, bytes } = event.data;
  void (async () => {
    const t0 = performance.now();
    try {
      const XLSX = await loadXlsx();
      const wb = XLSX.read(bytes, { type: "array" });

      // Early bail from the range string, before materialising cell arrays.
      const refViolation = checkWorkbookRefs(
        wb.SheetNames.map((name) => ({ name, ref: wb.Sheets[name]?.["!ref"] })),
      );
      if (refViolation) {
        ctx.postMessage({
          id,
          error: tooLargeMessage(refViolation),
          errorCode: "workbook_too_large",
          violation: refViolation,
          computeMs: performance.now() - t0,
        });
        return;
      }

      const sheets = wb.SheetNames.map((name) =>
        aoaToSheet(
          name,
          XLSX.utils.sheet_to_json(wb.Sheets[name], {
            header: 1,
            raw: false,
            defval: "",
            blankrows: false,
          }) as unknown[][],
        ),
      );

      // Authoritative check over the converted payload.
      const limitViolation = checkWorkbookLimit(sheets);
      if (limitViolation) {
        ctx.postMessage({
          id,
          error: tooLargeMessage(limitViolation),
          errorCode: "workbook_too_large",
          violation: limitViolation,
          computeMs: performance.now() - t0,
        });
        return;
      }

      ctx.postMessage({ id, sheets, computeMs: performance.now() - t0 });
    } catch (err) {
      ctx.postMessage({
        id,
        error: err instanceof Error ? err.message : String(err),
        computeMs: performance.now() - t0,
      });
    }
  })();
};

export {};
