import { useEffect, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import { useI18n } from "@core/i18n";
import { workerPool, TaskCanceledError } from "@core/workers/workerPool";
import {
  checkWorkbookLimit,
  checkWorkbookRefs,
  clampDimensions,
  XlsxWorkbookTooLargeError,
  type XlsxSizeViolation,
} from "./xlsxLimits";

/**
 * Excel preview (ADKM L4) — the one format we make genuinely EDITABLE (the user
 * asked for editable). SheetJS parses the .xlsx into plain cell arrays in a
 * worker; jspreadsheet-ce renders an interactive grid on the main thread. A
 * "Save" button serializes the grid back to .xlsx via SheetJS and writes it to
 * the vault (vault.modifyBinary) — edits persist only through the explicit Save
 * action, never the markdown autosave path (R102 data-safety boundary preserved).
 *
 * Security: jspreadsheet-ce renders ordinary cells with `textContent` and only
 * uses innerHTML when `parseHTML` / a `html` column type is explicitly enabled.
 * We never enable either, and the worker hands over plain strings, so workbook
 * cell content can never become executable markup. This replaces
 * x-data-spreadsheet, which rendered every value through `innerHTML`.
 *
 * Both SheetJS and jspreadsheet-ce are lazy-loaded via dynamic import.
 */

/** Grid-agnostic sheet payload produced by the worker. */
interface SheetPayload {
  name: string;
  data: string[][];
}

/** Minimal surface of a jspreadsheet worksheet we actually use. */
interface GridSheet {
  /** Raw cell values. jspreadsheet escapes only for display; reading here
   *  avoids writing HTML entities back into the saved workbook. */
  options: { data: (string | number | boolean)[][] };
}

function toPayload(name: string, aoa: unknown[][]): SheetPayload {
  return { name, data: aoa.map((row) => row.map((v) => (v == null ? "" : String(v)))) };
}

/*
 * T-063: SheetJS parsing runs through the shared WorkerPool (P1-2); only the
 * jspreadsheet grid and the explicit Save serialization stay on the main thread
 * (DOM / user action).
 */
async function parseInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<SheetPayload[]> {
  // Transfer the buffer only when the view owns the whole backing store; a
  // view over a larger pooled buffer must stay a structured clone.
  const backing = bytes.buffer;
  const transfer: Transferable[] =
    bytes.byteOffset === 0 && bytes.byteLength === backing.byteLength ? [backing] : [];
  return workerPool.submit<SheetPayload[]>({
    spec: {
      kind: "xlsx",
      url: new URL("./xlsx.worker.ts", import.meta.url),
      create: () => new Worker(new URL("./xlsx.worker.ts", import.meta.url), { type: "module" }),
    },
    payload: { bytes },
    transfer,
    priority: "visible",
    signal,
    decode: (reply) => {
      if (reply.errorCode === "workbook_too_large") {
        const violation = reply.violation as XlsxSizeViolation | null;
        if (violation) {
          throw new XlsxWorkbookTooLargeError(violation);
        }
        throw new Error(
          typeof reply.error === "string" && reply.error !== ""
            ? reply.error
            : "XLSX workbook exceeds preview limits",
        );
      }
      if (Array.isArray(reply.sheets)) return reply.sheets as SheetPayload[];
      throw new Error(
        typeof reply.error === "string" && reply.error !== ""
          ? reply.error
          : "XLSX worker returned no sheets",
      );
    },
  });
}

async function parseInPage(bytes: Uint8Array, signal?: AbortSignal): Promise<SheetPayload[]> {
  const XLSX = await import("xlsx");
  if (signal?.aborted) throw new TaskCanceledError();
  const wb = XLSX.read(bytes, { type: "array" });

  // Mirror the worker's size guard: the in-page fallback must not be an
  // unchecked path an oversized workbook can slip through.
  const refViolation = checkWorkbookRefs(
    wb.SheetNames.map((name) => ({ name, ref: wb.Sheets[name]?.["!ref"] })),
  );
  if (refViolation) throw new XlsxWorkbookTooLargeError(refViolation);

  const sheets = wb.SheetNames.map((name: string) =>
    toPayload(
      name,
      XLSX.utils.sheet_to_json(wb.Sheets[name], {
        header: 1,
        raw: false,
        defval: "",
        blankrows: false,
      }) as unknown[][],
    ),
  );
  const limitViolation = checkWorkbookLimit(sheets);
  if (limitViolation) throw new XlsxWorkbookTooLargeError(limitViolation);
  return sheets;
}

export function isXlsxWorkerActive(): boolean {
  return workerPool.hasActiveKind("xlsx");
}

export async function parseXlsx(bytes: Uint8Array, options: { forceInPage?: boolean; signal?: AbortSignal } = {}): Promise<SheetPayload[]> {
  if (options.signal?.aborted) throw new TaskCanceledError();
  if (options.forceInPage) return parseInPage(bytes, options.signal);
  try {
    return await parseInWorker(bytes, options.signal);
  } catch (error) {
    if (
      options.signal?.aborted ||
      error instanceof TaskCanceledError ||
      error instanceof XlsxWorkbookTooLargeError
    ) {
      throw error;
    }
    return parseInPage(bytes, options.signal);
  }
}

export function XlsxPreview({ path }: { path: string }) {
  const app = useApp();
  const t = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sheetsRef = useRef<GridSheet[] | null>(null);
  const sheetNamesRef = useRef<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let destroyGrid: (() => void) | null = null;
    setReady(false);
    setError(null);
    void (async () => {
      try {
        const bytes = await app.vault.readBinary(path);
        if (controller.signal.aborted) return;
        const sheets = await parseXlsx(bytes, { signal: controller.signal });
        if (controller.signal.aborted) return;
        // Defensive second gate: even if a worker reply slipped past its own
        // check, an oversized grid must never be mounted on the main thread.
        const limitViolation = checkWorkbookLimit(sheets);
        if (limitViolation) throw new XlsxWorkbookTooLargeError(limitViolation);
        const el = containerRef.current;
        if (!el) return;
        const jspreadsheet = (await import("jspreadsheet-ce")).default;
        if (controller.signal.aborted) return;
        // parseHTML stays off (the default): cells render via textContent, so a
        // malicious string in a workbook can never become live markup.
        const worksheets = sheets.map((sheet) => ({
          name: sheet.name,
          data: sheet.data,
          minDimensions: clampDimensions(
            sheet.data.length,
            sheet.data[0]?.length ?? 1,
          ),
        }));
        // The library attaches an internal `spreadsheet` handle to the root
        // element; cast to its declared element type (we never read that field).
        const gridEl = el as Parameters<typeof jspreadsheet.destroy>[0];
        // Security hardening: disable formula evaluation so a workbook cell
        // beginning with "=" is shown as plain text. jspreadsheet's formula
        // dependency resolver uses eval(); untrusted workbooks must never reach it.
        const instances = jspreadsheet(gridEl, {
          worksheets,
          tabs: sheets.length > 1,
          parseFormulas: false,
        });
        destroyGrid = () => {
          try {
            jspreadsheet.destroy(gridEl);
          } catch {
            /* ignore teardown errors */
          }
        };
        if (controller.signal.aborted) {
          destroyGrid();
          destroyGrid = null;
          return;
        }
        // We always pass array-form data, so every worksheet's options.data is
        // a CellValue[][] at runtime; narrow to the surface we consume.
        sheetsRef.current = instances as unknown as GridSheet[];
        sheetNamesRef.current = sheets.map((sheet) => sheet.name);
        if (!cancelled) setReady(true);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof XlsxWorkbookTooLargeError) {
          setError(t("attachment.xlsxTooLarge"));
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      destroyGrid?.();
      destroyGrid = null;
      sheetsRef.current = null;
    };
  }, [app, path]);

  // jspreadsheet sizes itself from its container; nudge the browser layout on
  // resize so wide/narrow panes keep showing the full grid.
  useEffect(() => {
    if (!ready) return;
    const onResize = () => {
      const el = containerRef.current;
      if (el) el.style.width = `${el.clientWidth}px`;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [ready]);

  const onSave = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setSavedFlash(false);
    try {
      const worksheets = sheetsRef.current;
      const XLSX = await import("xlsx");
      // Never overwrite the user's file with an empty workbook: a transient
      // read failure (or a grid with no sheets) would destroy every sheet.
      if (!Array.isArray(worksheets) || worksheets.length === 0) {
        throw new Error(t("attachment.xlsxNoData"));
      }
      const wb = XLSX.utils.book_new();
      worksheets.forEach((sheet, index) => {
        // Read the raw data model, not rendered innerHTML: jspreadsheet escapes
        // values for display, so saving through the DOM would corrupt `"<"` into
        // `"&lt;"`. Reading options.data keeps the original text intact.
        const aoa = sheet.options.data;
        const ws = XLSX.utils.aoa_to_sheet(aoa);
        const name = sheetNamesRef.current[index] || `Sheet${wb.SheetNames.length + 1}`;
        XLSX.utils.book_append_sheet(wb, ws, name);
      });
      const out = XLSX.write(wb, { type: "array", bookType: "xlsx" });
      await app.vault.modifyBinary(path, new Uint8Array(out));
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="format-xlsx" data-testid="xlsx-preview">
      {error ? (
        <div className="format-xlsx-error" role="alert" data-testid="xlsx-error">
          {error}
        </div>
      ) : null}
      <div className="format-xlsx-toolbar">
        <button
          className={"mod-cta" + (savedFlash ? " is-saved" : "")}
          onClick={onSave}
          disabled={!ready || saving}
          data-testid="xlsx-save"
        >
          {savedFlash ? t("attachment.saved") : t("attachment.save")}
        </button>
        <span className="format-xlsx-hint">{t("attachment.xlsxHint")}</span>
      </div>
      <div className="format-xlsx-grid" ref={containerRef} />
    </div>
  );
}
