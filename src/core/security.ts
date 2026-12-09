/**
 * A11 security-related preview settings.
 *
 * Restricted AsciiDoc preview: when ON, raw-HTML passthrough (`++++` blocks,
 * `pass:[...]` macros, inline `+++...+++`) is neutralized before conversion,
 * and the post-render sanitizer tightens its allowlist. Default OFF: passthrough
 * is a legitimate AsciiDoc capability, and turning it off by default would
 * confuse long-time users. The setting only affects the render pipeline; vault
 * files and the editor buffer are never rewritten.
 */
import { Store } from "./store";

const RESTRICT_ADOC_PASSTHROUGH_KEY = "geode.restrictAdocPassthrough";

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

/** Restricted AsciiDoc preview toggle. Default OFF (prior behavior). */
export const restrictAdocPassthrough = new Store<boolean>(
  readBool(RESTRICT_ADOC_PASSTHROUGH_KEY, false),
);

export function setRestrictAdocPassthrough(on: boolean): void {
  restrictAdocPassthrough.set(on);
  persistBool(RESTRICT_ADOC_PASSTHROUGH_KEY, on);
}
