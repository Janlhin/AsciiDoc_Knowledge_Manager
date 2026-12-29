/**
 * CSV / TSV parsing worker (issue #268).
 *
 * Parsing an RFC 4180 table with tens of thousands of rows is CPU-bound; the
 * jspreadsheet grid must stay on the main thread because it owns DOM. The
 * worker returns only plain string rows plus delimiter/truncation metadata.
 */
import { parseCsv, type CsvTable } from "./csvParser";

interface ParseRequest {
  id: number;
  text: string;
}

interface ParseResponse {
  id: number;
  table?: CsvTable;
  error?: string;
  computeMs?: number;
}

const ctx = self as unknown as {
  postMessage(message: ParseResponse): void;
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null;
};

ctx.onmessage = (event) => {
  const { id, text } = event.data;
  const t0 = performance.now();
  try {
    const table = parseCsv(text);
    ctx.postMessage({ id, table, computeMs: performance.now() - t0 });
  } catch (err) {
    ctx.postMessage({
      id,
      error: err instanceof Error ? err.message : String(err),
      computeMs: performance.now() - t0,
    });
  }
};

export {};
