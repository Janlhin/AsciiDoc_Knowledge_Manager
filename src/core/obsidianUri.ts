/**
 * URI parser and builder (PURE). Handles the app's own `adkm://` scheme plus
 * inbound `obsidian://` compatibility. The impure executor lives in
 * features/editor/obsidianUriHandler.ts; this module stays pure so it can be
 * reused by in-app routing and the OS deep-link bridge.
 */
import { Store } from "./store";

export const ADKM_URI_SCHEME = "adkm";
export const OBSIDIAN_URI_SCHEME = "obsidian";
export const APP_URI_SCHEMES = [ADKM_URI_SCHEME, OBSIDIAN_URI_SCHEME] as const;

const URI_LINKS_KEY = "geode.uriLinksEnabled";

function readUriLinksEnabled(): boolean {
  try {
    const raw = localStorage.getItem(URI_LINKS_KEY);
    // Default ON preserves the original behavior (Obsidian's own default is OFF).
    return raw === null ? true : raw === "true";
  } catch {
    return true;
  }
}

/** "Files & Links → Enable URI links" setting. When false, URI links in the
 *  reading view are treated as non-actionable non-HTTP anchors (preventDefault
 *  with no navigation). The parser and the __geodeUri probe are NOT gated —
 *  this only affects user-facing click routing. */
export const uriLinksEnabled = new Store<boolean>(readUriLinksEnabled());

export function setUriLinksEnabled(value: boolean): void {
  uriLinksEnabled.set(value);
  try {
    localStorage.setItem(URI_LINKS_KEY, String(value));
  } catch {
    /* storage unavailable */
  }
}

export type ObsidianAction =
  | { kind: "open"; vault?: string; file?: string; path?: string; heading?: string; block?: string }
  | { kind: "new"; vault?: string; file?: string; name?: string; content?: string }
  | { kind: "search"; vault?: string; query?: string }
  | { kind: "unknown"; action: string; params: Record<string, string> };

/** Build an `adkm://open` URI for a vault-relative file path. The full relative
 *  path keeps its extension (`.adoc`, `.md`, attachments, …) so the link
 *  round-trips to the exact file in the current vault. */
export function buildAdkmOpenUri(vaultName: string, path: string): string {
  return `adkm://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(path)}`;
}

/** Build the legacy `obsidian://open` URI (the `.md` suffix is stripped). */
export function buildOpenUri(vaultName: string, path: string): string {
  const file = path.replace(/\.md$/i, "");
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(file)}`;
}

/** Reject a vault-relative path that escapes the vault or carries control chars.
 *  Mirrors the vault's own path guard so deep-link targets can never address
 *  anything outside the current vault, even before metadata resolution. */
export function isSafeVaultRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:/.test(path)) {
    return false;
  }
  for (const ch of path) {
    const c = ch.charCodeAt(0);
    if (c < 0x20 || c === 0x7f) return false;
  }
  for (const seg of path.split(/[/\\]/)) {
    if (seg === "..") return false;
  }
  return true;
}

function parseForScheme(uri: string, scheme: string): URL | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.protocol !== `${scheme}:`) return null;
  return url;
}

function readParams(url: URL): (k: string) => string | undefined {
  return (k: string): string | undefined => {
    const v = url.searchParams.get(k);
    return v === null ? undefined : v;
  };
}

/** Parse an `adkm://` URI. Only `open` is accepted — read-only, no write actions. */
export function parseAdkmUri(uri: string): ObsidianAction | null {
  const url = parseForScheme(uri, ADKM_URI_SCHEME);
  if (!url) return null;
  const action = (url.hostname || url.pathname.replace(/^\/+/, "")).toLowerCase();
  if (action !== "open") return null;
  const get = readParams(url);
  const file = get("file") || undefined;
  const path = get("path") || undefined;
  if ((file !== undefined && !isSafeVaultRelativePath(file)) ||
      (path !== undefined && !isSafeVaultRelativePath(path))) {
    return null;
  }
  return { kind: "open", vault: get("vault"), file, path, heading: get("heading"), block: get("block") };
}

/** Parse an inbound `obsidian://` URI (preserved for compatibility). */
export function parseObsidianUri(uri: string): ObsidianAction | null {
  const url = parseForScheme(uri, OBSIDIAN_URI_SCHEME);
  if (!url) return null;
  const action = (url.hostname || url.pathname.replace(/^\/+/, "")).toLowerCase();
  const get = readParams(url);
  switch (action) {
    case "open":
      return { kind: "open", vault: get("vault"), file: get("file"), path: get("path"), heading: get("heading"), block: get("block") };
    case "new":
      return { kind: "new", vault: get("vault"), file: get("file"), name: get("name"), content: get("content") };
    case "search":
      return { kind: "search", vault: get("vault"), query: get("query") };
    default: {
      const params: Record<string, string> = {};
      url.searchParams.forEach((v, k) => {
        params[k] = v;
      });
      return { kind: "unknown", action, params };
    }
  }
}

/** True for a URI whose scheme is handled by the app. */
export function isAppUri(uri: string): boolean {
  const lower = uri.trim().toLowerCase();
  return APP_URI_SCHEMES.some((scheme) => lower.startsWith(`${scheme}:`));
}

/** Parse either supported scheme. */
export function parseAppUri(uri: string): ObsidianAction | null {
  return parseAdkmUri(uri) ?? parseObsidianUri(uri);
}
