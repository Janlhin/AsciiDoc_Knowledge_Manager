/**
 * #400 — batch HTML site export preference.
 *
 * `geode.exportPreserveInternalLinks` (default false): when a folder or search
 * result set is exported as an HTML site package, rewrite internal links
 * between exported notes to their relative `./<page>.html` targets. Off keeps
 * them inert and relies on the generated `index.html` table of contents.
 *
 * Mirrors the localStorage Store + setter pattern (`linkRewrite.autoUpdateLinks`).
 */
import { Store } from "./store";

const STORAGE_KEY = "geode.exportPreserveInternalLinks";

function readInitial(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export const exportPreserveInternalLinks = new Store<boolean>(readInitial());

export function setExportPreserveInternalLinks(on: boolean): void {
  exportPreserveInternalLinks.set(on);
  try {
    localStorage.setItem(STORAGE_KEY, String(on));
  } catch {
    /* storage unavailable — session-only */
  }
}
