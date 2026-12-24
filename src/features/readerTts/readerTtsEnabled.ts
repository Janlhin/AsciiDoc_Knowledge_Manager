/**
 * Issue #70 — enablement gate for the reader-aloud (TTS) builtin plugin.
 *
 * The PluginManager is the single source of truth for whether the reading-view
 * read-aloud bar is available. Feature/app components read
 * `app.plugins.isEnabled(READER_TTS_PLUGIN_ID)`; this helper keeps the id in
 * one place and defaults to enabled when the manager is absent (unit tests
 * mount views with a minimal fake app that has no plugins).
 */
import type { PluginManager } from "@core/plugins";

/** Compiled-in plugin id for the reading-view read-aloud bar. */
export const READER_TTS_PLUGIN_ID = "reader-tts";

/** True when the reader-aloud plugin is enabled; true when the manager is unavailable. */
export function isReaderTtsEnabled(
  plugins: Pick<PluginManager, "isEnabled"> | undefined,
): boolean {
  return plugins?.isEnabled(READER_TTS_PLUGIN_ID) ?? true;
}
