/**
 * Shared URL-scheme allowlist for places that open / navigate to a link target
 * outside the sanitized DOM (e.g. the editor live-preview click handler).
 *
 * Browsers strip ASCII control characters while parsing URLs, so a
 * `" \tjava\nscript:alert(1)"` still resolves as `javascript:` to the opener.
 * We compact those characters and decode a handful of character references
 * before looking at the scheme — the same normalization the AsciiDoc preview
 * sanitizer applies to href/src attributes.
 */

/** Schemes a navigation target may legally use. */
export const SAFE_URL_SCHEMES: ReadonlySet<string> = new Set([
  "http",
  "https",
  "mailto",
  "tel",
]);

/** ASCII control + space characters the parser would strip before scheme matching. */
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/g;

function fromCodePointSafe(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** Defense-in-depth entity decoding (the DOM parser decodes once on its own). */
export function decodeCharacterReferences(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);?/g, (_full, hex: string) =>
      fromCodePointSafe(Number.parseInt(hex, 16)),
    )
    .replace(/&#([0-9]+);?/g, (_full, dec: string) =>
      fromCodePointSafe(Number.parseInt(dec, 10)),
    )
    .replace(/&(?:tab|newline|colon|sol|ast|amp);/gi, (full) => {
      switch (full.toLowerCase()) {
        case "&tab;":
        case "&newline;":
          return "\t";
        case "&colon;":
          return ":";
        case "&sol;":
          return "/";
        case "&ast;":
          return "*";
        default:
          return "&";
      }
    });
}

/**
 * Normalize a candidate navigation URL.
 *
 * Returns the original target when the scheme is allowlisted, or the target is
 * a same-document anchor (`#…`), a protocol-relative URL (`//…`) or an
 * app-relative path with no scheme at all. Returns `null` for a blocked scheme
 * such as `javascript:`, `data:`, `vbscript:`, `file:`, `blob:` or `about:` —
 * including mixed-case, whitespace-prefixed, control-character and
 * entity-encoded variants.
 *
 * Allowed relative paths keep their raw form (spaces in vault filenames must
 * not be compacted); the control/space stripping is applied to a throwaway copy
 * used only to detect the scheme bypass.
 */
export function normalizeSafeUrl(raw: string): string | null {
  const decoded = decodeCharacterReferences(raw);
  const compact = decoded.replace(CONTROL_OR_SPACE_RE, "");
  const lower = compact.toLowerCase();
  if (lower === "" || lower === "#") return "#";
  // Same-document anchor and protocol-relative network URL: no script scheme.
  if (lower.startsWith("#") || lower.startsWith("//")) return raw;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/.exec(lower);
  // No scheme ⇒ app-relative path / vault xref, which is safe.
  if (!schemeMatch) return raw;
  return SAFE_URL_SCHEMES.has(schemeMatch[1]) ? raw : null;
}

/** True when the URL may be opened externally / navigated to from the preview. */
export function isSafeUrl(raw: string): boolean {
  return normalizeSafeUrl(raw) !== null;
}
