/**
 * Issue #70 — enablement gate for the graph builtin plugin.
 *
 * The PluginManager is the single source of truth for whether the graph
 * feature (CPU graph + GPU graph) is available. Feature/app components read
 * `app.plugins.isEnabled(GRAPH_PLUGIN_ID)`; this helper keeps the id in one
 * place and defaults to enabled when the manager is absent (unit tests mount
 * views with a minimal fake app that has no plugins).
 */
import type { PluginManager } from "@core/plugins";

/** Compiled-in plugin id for the graph feature (covers CPU + GPU graph). */
export const GRAPH_PLUGIN_ID = "graph";

/** True when the graph plugin is enabled; true when the manager is unavailable. */
export function isGraphEnabled(
  plugins: Pick<PluginManager, "isEnabled"> | undefined,
): boolean {
  return plugins?.isEnabled(GRAPH_PLUGIN_ID) ?? true;
}
