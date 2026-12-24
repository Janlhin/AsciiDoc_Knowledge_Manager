/**
 * Issue #70 — the graph feature owns its command contribution.
 *
 * `app:open-graph` (Mod+G), `app:open-gpu-graph` and `graph:open-local` keep
 * their ids and hotkeys. The registrar is shared-shape (a full GeodeApp and
 * the PluginManager AppHandle both satisfy it), so the graph plugin re-registers
 * these from onload without a cast. The AppHandle Proxy tracks every disposer,
 * so disable() unregisters the commands and repeated enable/disable cannot
 * duplicate an id.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type GraphCommandsApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerGraphCommands(app: GraphCommandsApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:open-graph",
      name: () => t("cmd.openGraph"),
      hotkey: "Mod+G",
      callback: () => app.workspace.openGraph(),
    }),
    app.commands.register({
      // T-063: standalone GPU-accelerated graph view (separate singleton tab).
      id: "app:open-gpu-graph",
      name: () => t("cmd.openGpuGraph"),
      callback: () => app.workspace.openGpuGraph(),
    }),
    app.commands.register({
      // R240: open the graph anchored to the active note (Obsidian "Open local graph").
      // GraphView already supports local mode (R103/R110); this opens it + flips to local.
      id: "graph:open-local",
      name: () => t("cmd.openLocalGraph"),
      callback: () => {
        app.workspace.openLocalGraphRequest.set(true);
        app.workspace.openGraph();
      },
    }),
  ];
}
