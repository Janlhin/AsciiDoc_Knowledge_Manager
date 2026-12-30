import { useEffect, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import { useI18n } from "@core/i18n";
import { fileExtension } from "@core/attachments";
import { workerPool, TaskCanceledError } from "@core/workers/workerPool";
import { CSV_MAX_BYTES, CsvTooLargeError, parseCsv, type CsvTable } from "./csvParser";
import { checkWorkbookLimit, clampDimensions, XlsxWorkbookTooLargeError } from "./xlsxLimits";
import { useFormatResource } from "./useFormatResource";

/**
 * CSV / TSV read-only table preview (issue #268).
 *
 * RFC 4180 parsing (quotes, escaped quotes, embedded newlines, BOM, `,` / `\t`
 * auto-detection) runs in the shared workerPool and reuses the `xlsxLimits.ts`
 * caps; jspreadsheet-ce renders the grid with `parseHTML` off (default),
 * `parseFormulas: false` (no eval), `editable: false`, and cells as plain
 * strings. Source text editing is untouched — no CSV write-back (L4 read-only).
 */
async function parseCsvInWorker(text: string, signal?: AbortSignal): Promise<CsvTable> {
  return workerPool.submit<CsvTable>({
    spec: {
      kind: "csv",
      url: new URL("./csv.worker.ts", import.meta.url),
      create: () => new Worker(new URL("./csv.worker.ts", import.meta.url), { type: "module" }),
    },
    payload: { text },
    priority: "visible",
    signal,
    decode: (reply) => {
      if (reply.table && typeof reply.table === "object") return reply.table as CsvTable;
      throw new Error(
        typeof reply.error === "string" && reply.error !== ""
          ? reply.error
          : "CSV worker returned no table",
      );
    },
  });
}

export async function parseCsvPreview(
  text: string,
  options: { forceInPage?: boolean; signal?: AbortSignal } = {},
): Promise<CsvTable> {
  if (options.signal?.aborted) throw new TaskCanceledError();
  if (options.forceInPage) return parseCsv(text);
  try {
    return await parseCsvInWorker(text, options.signal);
  } catch (error) {
    if (
      options.signal?.aborted ||
      error instanceof TaskCanceledError ||
      error instanceof CsvTooLargeError
    ) {
      throw error;
    }
    return parseCsv(text);
  }
}

export function isCsvWorkerActive(): boolean {
  return workerPool.hasActiveKind("csv");
}

const EMPTY: CsvTable = { rows: [], delimiter: ",", truncated: false };

export function CsvPreview({ path }: { path: string }) {
  const app = useApp();
  const t = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const destroyRef = useRef<(() => void) | null>(null);
  const [ready, setReady] = useState(false);
  const [gridError, setGridError] = useState(false);

  const { data, failed } = useFormatResource<CsvTable>(path, async (isCancelled) => {
    setReady(false);
    const controller = new AbortController();
    controllerRef.current = controller;
    const stopped = () => isCancelled() || controller.signal.aborted;

    const bytes = await app.vault.readBinary(path);
    if (stopped()) return { data: EMPTY };
    if (bytes.byteLength > CSV_MAX_BYTES) throw new CsvTooLargeError();
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (stopped()) return { data: EMPTY };
    const table = await parseCsvPreview(text, { signal: controller.signal });
    if (stopped()) return { data: EMPTY };

    // Defensive second gate (mirrors XlsxPreview): never mount an oversized grid.
    const violation = checkWorkbookLimit([{ name: fileExtension(path).toUpperCase(), data: table.rows }]);
    if (violation) throw new XlsxWorkbookTooLargeError(violation);
    return { data: table };
  }, () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  });

  // Mount the grid only after the stable container is in the DOM and data is ready.
  useEffect(() => {
    const el = containerRef.current;
    if (data === null || !el) return;
    let cancelled = false;
    void (async () => {
      const jspreadsheet = (await import("jspreadsheet-ce")).default;
      if (cancelled || containerRef.current !== el) return;
      const gridEl = el as Parameters<typeof jspreadsheet.destroy>[0];
      const worksheets = [
        {
          name: fileExtension(path) === "tsv" ? "TSV" : "CSV",
          data: data.rows,
          minDimensions: clampDimensions(data.rows.length, data.rows[0]?.length ?? 1),
          editable: false,
        },
      ];
      jspreadsheet(gridEl, {
        worksheets,
        tabs: false,
        // parseHTML stays off and parseFormulas false: cells render via
        // textContent and `=` cells are plain text, never evaluated.
        parseFormulas: false,
      });
      destroyRef.current = () => {
        try {
          jspreadsheet.destroy(gridEl);
        } catch {
          /* ignore teardown errors */
        }
      };
      setReady(true);
    })().catch((err) => {
      console.error("[csv-preview] failed to load jspreadsheet", err);
      if (!cancelled) setGridError(true);
    });
    return () => {
      cancelled = true;
      destroyRef.current?.();
      destroyRef.current = null;
      setReady(false);
    };
  }, [data, path]);

  useEffect(() => {
    if (!ready) return;
    const onResize = () => {
      const el = containerRef.current;
      if (el) el.style.width = `${el.clientWidth}px`;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [ready]);

  if (failed || gridError) {
    return (
      <div className="attachment-placeholder" data-testid="format-error">
        <span>{t("attachment.loadFailed")}</span>
      </div>
    );
  }

  const rowCount = data?.rows.length ?? 0;
  const colCount = data?.rows.reduce((max, row) => Math.max(max, row.length), 0) ?? 0;
  return (
    <div className="format-csv" data-testid="csv-preview" data-csv-delimiter={data?.delimiter ?? ""}>
      <div className="format-csv-toolbar">
        <span className="format-csv-hint">{t("attachment.csvHint")}</span>
        {data === null ? (
          <span className="format-csv-count">{t("attachment.rendering")}</span>
        ) : (
          <>
            <span className="format-csv-count">{rowCount} × {colCount}</span>
            {data.truncated && (
              <span className="format-csv-notice" data-testid="csv-truncated">
                {t("attachment.csvTruncated", { count: rowCount })}
              </span>
            )}
          </>
        )}
      </div>
      <div className="format-csv-grid" ref={containerRef} />
    </div>
  );
}
