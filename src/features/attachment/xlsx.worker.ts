/**
 * P1-2: XLSX parsing worker.
 *
 * SheetJS `read()` + `sheet_to_json()` turn OOXML into plain cell arrays; that
 * is CPU-bound and can be large. The grid itself (jspreadsheet-ce) must stay on
 * the main thread because it owns DOM. This worker returns only serialisable
 * `{ name, data }` sheet objects — a grid-agnostic shape the caller maps to the
 * editor's own format.
 */
interface ParseRequest {
  id: number;
  bytes: Uint8Array;
}

interface ParseResponse {
  id: number;
  sheets?: unknown[];
  error?: string;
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

ctx.onmessage = (event) => {
  const { id, bytes } = event.data;
  void (async () => {
    const t0 = performance.now();
    try {
      const XLSX = await loadXlsx();
      const wb = XLSX.read(bytes, { type: "array" });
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
