import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerGraphCommands } from "@features/graph/graphCommands";

/**
 * Issue #70 — the graph feature (CPU graph + GPU graph) as a real builtin plugin.
 *
 * The two singleton tabs share one entry surface: `workspace.openGraph()` and
 * `openGpuGraph()` belong to the same feature, the GPU view falls back to the
 * plain Canvas2D `GraphView`, and there is no safe way to ship the GPU view on
 * its own, so they are one plugin rather than two.
 *
 * The command ids (`app:open-graph`, `app:open-gpu-graph`, `graph:open-local`)
 * and the `Mod+G` hotkey are unchanged; only the owner moved from App.tsx's
 * effect to this plugin. onload receives the PluginManager AppHandle, whose
 * `commands.register` Proxy tracks the disposers, so disable() unregisters the
 * commands and re-enable cannot duplicate an id.
 */
export const graphPlugin: GeodePlugin = {
  id: "graph",
  name: () => t("cmdSource.graph"),
  description: () => t("settings.corePlugin.graphDesc"),
  version: "1.0.0",

  onload(app) {
    registerGraphCommands(app);
  },
};
