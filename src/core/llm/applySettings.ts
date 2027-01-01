/**
 * Issue #478 — "require diff confirmation before applying an AI proofread
 * finding". Persisted under the exact localStorage key fixed by the issue
 * contract (`adkm.ai.applyRequireDiff`), default ON (true): applying is only
 * possible from the line-level diff preview, so a whole-document overwrite can
 * never happen silently. Turning it off adds a direct per-finding shortcut;
 * "apply all" still requires the diff confirmation.
 */
import { Store } from "../store";

export const APPLY_REQUIRE_DIFF_KEY = "adkm.ai.applyRequireDiff";

function readInitial(): boolean {
  try {
    return localStorage.getItem(APPLY_REQUIRE_DIFF_KEY) !== "false";
  } catch {
    return true;
  }
}

/** Observable setting (default true). */
export const applyRequireDiff = new Store<boolean>(readInitial());

export function setApplyRequireDiff(on: boolean): void {
  applyRequireDiff.set(on);
  try {
    localStorage.setItem(APPLY_REQUIRE_DIFF_KEY, String(on));
  } catch {
    /* storage unavailable — session-only */
  }
}
