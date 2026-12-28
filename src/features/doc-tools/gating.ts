/**
 * Issue #70 — enablement gate for the doc-tool builtin plugins (doc-audit /
 * bilingual-align / ref-check).
 *
 * The PluginManager is the single source of truth for whether each tool's
 * singleton view is available. Feature/app components read
 * `isToolEnabled(app.plugins, PLUGIN_ID)`; the helper keeps the ids in one place
 * and defaults to enabled when the manager is absent (unit tests mount views
 * with a minimal fake app that has no plugins).
 */
import type { PluginManager } from "@core/plugins";

/** Compiled-in plugin id for the documentation convention audit. */
export const DOC_AUDIT_PLUGIN_ID = "doc-audit";
/** Compiled-in plugin id for the bilingual alignment report. */
export const BILINGUAL_ALIGN_PLUGIN_ID = "bilingual-align";
/** Compiled-in plugin id for the reference-check report. */
export const REF_CHECK_PLUGIN_ID = "ref-check";

/** True when the tool plugin is enabled; true when the manager is unavailable. */
export function isToolEnabled(
  plugins: Pick<PluginManager, "isEnabled"> | undefined,
  pluginId: string,
): boolean {
  return plugins?.isEnabled(pluginId) ?? true;
}
