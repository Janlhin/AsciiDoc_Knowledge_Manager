/**
 * Text-file export (R7) — backs the export feature's "save as…" flow.
 * Desktop: the backend opens the native save dialog and writes the file
 * (`export_save_text`); the renderer only passes a suggested name and content.
 * Browser: Blob + anchor download (no dialog — always resolves "saved").
 * #400 adds the binary counterpart `saveBinaryFile` (`export_save_binary`,
 * base64 payload) for the batch HTML site ZIP.
 *
 * Mirrors core/net.ts's dual-end pattern: Tauri modules are loaded via dynamic
 * import so the browser build never pulls them in.
 */
import { Store } from "./store";
import { isTauri } from "./vault";

export interface SaveTextFileOptions {
  /** e.g. "Welcome.html" */
  suggestedName: string;
  /** dialog filter label, e.g. "HTML" */
  filterName: string;
  /** dialog filter extensions, e.g. ["html"] */
  extensions: string[];
}

/** How long the browser download anchor stays in the DOM — Playwright's
 *  download event needs to observe it before it is removed. */
const DOWNLOAD_ANCHOR_TTL_MS = 10_000;

/**
 * Save `content` as a UTF-8 text file.
 * Desktop: returns "cancelled" when the user dismisses the save dialog.
 * Browser: triggers a download via a temporary anchor and resolves "saved".
 */
export async function saveTextFile(
  content: string,
  opts: SaveTextFileOptions,
): Promise<"saved" | "cancelled"> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    // Rust returns the written path (`Some(String)`) on success and `null`
    // (`None`) on cancel; `false` is treated as cancel for defensive parity.
    const saved = await invoke<string | null | false>("export_save_text", {
      suggestedName: opts.suggestedName,
      filterName: opts.filterName,
      extensions: opts.extensions,
      content,
    });
    return !saved ? "cancelled" : "saved";
  }

  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  downloadBlob(blob, opts.suggestedName);
  return "saved";
}

/** Trigger a browser download for `blob` through a temporary anchor. */
function downloadBlob(blob: Blob, suggestedName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.setAttribute("data-testid", "export-download");
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  window.setTimeout(() => {
    anchor.remove();
    URL.revokeObjectURL(url);
  }, DOWNLOAD_ANCHOR_TTL_MS);
}

/** Per-chunk size for byte → base64: spreading a whole archive into
 *  `String.fromCharCode` would blow the argument limit on large ZIPs. */
const BASE64_CHUNK = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  }
  return btoa(binary);
}

export interface SaveBinaryFileOptions extends SaveTextFileOptions {
  /** Blob MIME type for the browser download (default application/octet-stream). */
  mime?: string;
}

/**
 * #400: save binary `bytes` (the batch HTML site ZIP).
 * Desktop: the backend opens the native save dialog and writes the decoded
 * bytes (`export_save_binary`, base64 over the JSON IPC bridge) — the renderer
 * never supplies a target path. Browser: Blob download (always "saved").
 */
export async function saveBinaryFile(
  bytes: Uint8Array,
  opts: SaveBinaryFileOptions,
): Promise<"saved" | "cancelled"> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const saved = await invoke<string | null | false>("export_save_binary", {
      suggestedName: opts.suggestedName,
      filterName: opts.filterName,
      extensions: opts.extensions,
      data: bytesToBase64(bytes),
    });
    return !saved ? "cancelled" : "saved";
  }

  // copy into a plain ArrayBuffer-backed view so the Blob owns exact bytes
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  downloadBlob(new Blob([buffer], { type: opts.mime ?? "application/octet-stream" }), opts.suggestedName);
  return "saved";
}

/** Issue #405 (settings batch 2): in batch HTML exports, rewrite internal links
 *  to relative `.html` paths inside the exported package. Default OFF = the
 *  prior behaviour (links are left as-is). The rewrite itself is tracked by the
 *  batch-export feature issue; this store is the setting skeleton. */
const EXPORT_PRESERVE_INTERNAL_LINKS_KEY = "geode.exportPreserveInternalLinks";

function readExportBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

export const exportPreserveInternalLinks = new Store<boolean>(
  readExportBool(EXPORT_PRESERVE_INTERNAL_LINKS_KEY, false),
);

export function setExportPreserveInternalLinks(on: boolean): void {
  exportPreserveInternalLinks.set(on);
  try {
    localStorage.setItem(EXPORT_PRESERVE_INTERNAL_LINKS_KEY, String(on));
  } catch {
    /* storage unavailable — session-only */
  }
}
