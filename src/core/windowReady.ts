import { isTauri } from "./vault";

/**
 * Startup hand-off: tell the backend the renderer's first frame is painted so
 * it can reveal the main window (the window is created hidden).
 *
 * - No-op outside Tauri (browser dev / tests).
 * - Fires at most once per session.
 * - IPC failures are logged via the existing console channel but never thrown:
 *   the backend's timed fallback still shows the window.
 */
let reported = false;

export async function reportWindowReady(): Promise<void> {
  if (reported || !isTauri()) return;
  reported = true;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("window_ready");
  } catch (err) {
    console.warn("[window] ready signal failed", err);
  }
}
