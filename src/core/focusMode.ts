/**
 * Issue #475 — focus writing mode: the in-memory overlay state.
 *
 * Focus mode is a transient overlay, not a preference: `focusMode` is never
 * written to localStorage / the workspace snapshot, so a crash or restart
 * naturally lands back in normal mode. The shell derives its effective chrome
 * from it instead of mutating `showRibbon` / `showStatusBar` /
 * `showTabTitleBar` / the workspace's sidebar flags, which is what makes
 * exiting restore the exact prior layout.
 *
 * The only persisted value is the opt-out `adkm.focus.autoHideSidebars`
 * (default true), which decides whether entering focus mode also hides both
 * sidebars. Kept DOM-free so the state + preference rules are testable
 * without a browser; the DOM side effects (the readable column) live in
 * `./appearance`.
 */
import { Store } from "./store";

/** Persisted preference key (the only storage this feature uses). */
export const FOCUS_AUTO_HIDE_SIDEBARS_KEY = "adkm.focus.autoHideSidebars";

function readAutoHideSidebars(): boolean {
  try {
    const v = localStorage.getItem(FOCUS_AUTO_HIDE_SIDEBARS_KEY);
    return v === null ? true : v === "true";
  } catch {
    return true;
  }
}

/** Whether focus mode also hides the left/right sidebars. Default ON. */
export const focusAutoHideSidebars = new Store<boolean>(readAutoHideSidebars());

export function setFocusAutoHideSidebars(on: boolean): void {
  focusAutoHideSidebars.set(on);
  try {
    localStorage.setItem(FOCUS_AUTO_HIDE_SIDEBARS_KEY, String(on));
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Transient focus-mode flag. Memory only — never persisted. */
export const focusMode = new Store<boolean>(false);
