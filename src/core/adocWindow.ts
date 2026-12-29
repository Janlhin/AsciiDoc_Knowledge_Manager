/**
 * Issue #273: cross-file AsciiDoc xref → independent application window.
 *
 * Pure path / label / URL helpers plus a thin Tauri `WebviewWindow` host.
 * Kept in `core` so both `features/editor/adocXref` and `main.tsx` (startup
 * `?adoc-open=` handling) can share the same contract. The Tauri API modules
 * are imported lazily so the browser build never loads them.
 *
 * A window label is a stable FNV-1a hash of the normalized vault-relative
 * target path, so clicking the same target twice deduplicates to the same
 * window even across processes/sessions. `emitTo` on dedup lets the already
 * open window jump to the requested anchor without re-running bootstrap.
 */
import { isTauri } from "./vault";

export const ADOC_REVEAL_EVENT = "adoc:reveal-anchor";
export const ADOC_WINDOW_LABEL_PREFIX = "adoc-";

export type AdocWindowDispatch = "created" | "focused" | "unavailable";

export interface AdocOpenParams {
  path: string;
  anchor: string;
}

export interface AdocWindowOptions {
  url: string;
  title: string;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  center: boolean;
  visible: boolean;
  dragDropEnabled: boolean;
}

export interface AdocWindowHandle {
  setFocus(): Promise<void>;
}

/** Injectable window host — the real Tauri host or a test double. */
export interface AdocWindowHost {
  getWindow(label: string): Promise<AdocWindowHandle | null>;
  createWindow(label: string, options: AdocWindowOptions): Promise<void>;
  emitReveal(label: string, path: string, anchor: string): Promise<void>;
}

/** Normalize a vault-relative file path; reject traversal / absolute / control chars. */
export function normalizeAdocPath(raw: string): string | null {
  let text = raw.trim().replace(/\\/g, "/");
  if (!text || text.includes("\0") || /^[a-zA-Z]:/.test(text)) return null;
  text = text.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (!text || text.startsWith("/")) return null;
  const parts = text.split("/").filter((p) => p !== ".");
  if (parts.length === 0 || parts.some((p) => p === ".." || p === "")) return null;
  return parts.join("/");
}

/** Stable, Tauri-label-safe (`[a-zA-Z-/:_]`) window label for a target path. */
export function adocWindowLabel(path: string): string | null {
  const normalized = normalizeAdocPath(path);
  if (!normalized) return null;
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${ADOC_WINDOW_LABEL_PREFIX}${(hash >>> 0).toString(36)}`;
}

/** Startup URL for a new window: `?adoc-open=<encoded path>&anchor=<subpath>`. */
export function buildAdocOpenUrl(path: string, anchor = ""): string {
  const url = `?adoc-open=${encodeURIComponent(path)}`;
  return anchor ? `${url}&anchor=${encodeURIComponent(anchor)}` : url;
}

/** Parse the startup parameter (accepts a full `location.search` or query body). */
export function parseAdocOpenParams(search: string): AdocOpenParams | null {
  if (!search) return null;
  const query = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(query);
  const raw = params.get("adoc-open");
  if (!raw) return null;
  const path = normalizeAdocPath(raw);
  if (!path) return null;
  return { path, anchor: params.get("anchor") ?? "" };
}

/** Native window title derived from the target file's basename. */
export function adocWindowTitle(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name ? `${name} — ADKM` : "ADKM";
}

/** Default host backed by `@tauri-apps/api`; returns "unavailable" outside Tauri. */
export function defaultAdocWindowHost(): AdocWindowHost {
  return {
    async getWindow(label) {
      if (!isTauri()) return null;
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      return WebviewWindow.getByLabel(label);
    },
    async createWindow(label, options) {
      if (!isTauri()) throw new Error("Tauri WebviewWindow API unavailable");
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const win = new WebviewWindow(label, options);
      void win.once<string>("tauri://error", (event) => {
        console.error("[adoc-window] create failed", event.payload);
      });
    },
    async emitReveal(label, path, anchor) {
      if (!isTauri()) return;
      const { emitTo } = await import("@tauri-apps/api/event");
      await emitTo(label, ADOC_REVEAL_EVENT, { path, anchor });
    },
  };
}

/**
 * Open (or focus) the dedicated window for `path`. Never throws: any host
 * failure degrades to `"unavailable"` so the caller can fall back to the
 * same-window behaviour.
 */
export async function openAdocWindow(
  path: string,
  anchor = "",
  host?: AdocWindowHost,
): Promise<AdocWindowDispatch> {
  const normalized = normalizeAdocPath(path);
  const label = normalized ? adocWindowLabel(normalized) : null;
  if (!normalized || !label) return "unavailable";
  // Outside Tauri (browser dev / jsdom) there is no WebviewWindow host unless
  // a test double was injected — degrade silently to the same-window path.
  const activeHost = host ?? (isTauri() ? defaultAdocWindowHost() : null);
  if (!activeHost) return "unavailable";
  try {
    const existing = await activeHost.getWindow(label);
    if (existing) {
      await existing.setFocus();
      if (anchor) await activeHost.emitReveal(label, normalized, anchor);
      return "focused";
    }
    await activeHost.createWindow(label, {
      url: buildAdocOpenUrl(normalized, anchor),
      title: adocWindowTitle(normalized),
      width: 1280,
      height: 820,
      minWidth: 800,
      minHeight: 560,
      center: true,
      visible: true,
      dragDropEnabled: false,
    });
    return "created";
  } catch (err) {
    console.warn("[adoc-window] failed to dispatch window", err);
    return "unavailable";
  }
}
