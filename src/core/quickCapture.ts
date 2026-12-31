/**
 * Issue #405 (settings batch 2) — Quick Capture destination folder.
 *
 * The setting is a persisted vault-relative folder where quick-captured notes
 * are saved: "Quick Capture folder" (`geode.quickCaptureFolder`), default
 * "00 Inbox". The capture flow itself is tracked by the Quick Capture feature
 * issue; this module owns the single setting skeleton (default + persistence)
 * so the settings UI, search index and the future feature share one source.
 */
import { Store } from "./store";

const STORAGE_KEY = "geode.quickCaptureFolder";

export const QUICK_CAPTURE_FOLDER_DEFAULT = "00 Inbox";

function readQuickCaptureFolder(): string {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return stored === null ? QUICK_CAPTURE_FOLDER_DEFAULT : stored;
  } catch {
    return QUICK_CAPTURE_FOLDER_DEFAULT;
  }
}

/** Stored RAW (trimmed at consumption, same convention as dailyNoteFolder). */
export const quickCaptureFolder = new Store<string>(readQuickCaptureFolder());

export function setQuickCaptureFolder(folder: string): void {
  quickCaptureFolder.set(folder);
  try {
    localStorage.setItem(STORAGE_KEY, folder);
  } catch {
    /* storage unavailable — session-only */
  }
}
