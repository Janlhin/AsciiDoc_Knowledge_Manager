/**
 * Issue #477: AsciiDoc render-tier settings.
 *
 * `adkm.asciidoctor.respectHeaderAttributes` (default OFF): when enabled, the
 * preview/export pipeline extracts whitelisted render attributes from the
 * AsciiDoc document header (`:toc:`, `:sectnums:`, `:icons:`, `:stem:`, …) and
 * merges them into the shared `buildAdocAttributes` map. Default OFF keeps the
 * pre-existing render output byte-for-byte; unsafe attributes such as
 * `:include-dir:` or `:imagesdir:` are always rejected by the whitelist.
 */
import { Store } from "./store";

export const RESPECT_HEADER_ATTRIBUTES_KEY = "adkm.asciidoctor.respectHeaderAttributes";

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

function persistBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Respect AsciiDoc document-header render attributes. Default OFF. */
export const respectHeaderAttributes = new Store<boolean>(
  readBool(RESPECT_HEADER_ATTRIBUTES_KEY, false),
);

export function setRespectHeaderAttributes(on: boolean): void {
  respectHeaderAttributes.set(on);
  persistBool(RESPECT_HEADER_ATTRIBUTES_KEY, on);
}
