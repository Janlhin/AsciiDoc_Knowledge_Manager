/**
 * Issue #70 — enablement gate for the editor builtin plugin.
 *
 * The PluginManager is the single source of truth for whether the editor
 * feature (the built-in CodeMirror editor and its command set) is available.
 * App components read `app.plugins.isEnabled(EDITOR_PLUGIN_ID)`; this helper
 * keeps the id in one place and defaults to enabled when the manager is absent
 * (unit tests mount views with a minimal fake app that has no plugins).
 */
import type { PluginManager } from "@core/plugins";

/** Compiled-in plugin id for the built-in editor. */
export const EDITOR_PLUGIN_ID = "editor"; // #70 builtin editor plugin id

/** True when the editor plugin is enabled; true when the manager is unavailable. */
export function isEditorEnabled(
  plugins: Pick<PluginManager, "isEnabled"> | undefined,
): boolean {
  return plugins?.isEnabled(EDITOR_PLUGIN_ID) ?? true;
}
