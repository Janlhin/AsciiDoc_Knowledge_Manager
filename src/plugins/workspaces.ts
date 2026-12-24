import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import type { Workspace } from "@core/workspace";
import { registerWorkspacesCommands } from "@features/workspaces/workspacesCommands";

/**
 * Issue #70 — workspaces as a real builtin plugin.
 *
 * The plugin owns the `workspace:manage` command; the AppHandle Proxy tracks its
 * disposer, so disable() unregisters it and re-enable() cannot duplicate it.
 * The WorkspacesModal remains shell-hosted: the shell only mounts it while this
 * plugin is enabled, and onunload closes it if it was open at disable time, so
 * nothing lingers on screen after a toggle off.
 *
 * Row `workspaces` defaults to disabled (CORE_PLUGIN_ROWS, defaultEnabled=false);
 * the registry still seeds the initial flag from the persisted enabled set on
 * boot, same as every other builtin.
 */
let ownedWorkspace: Workspace | undefined;

export const workspacesPlugin: GeodePlugin = {
  id: "workspaces",
  name: () => t("settings.corePlugin.workspaces"),
  description: () => t("settings.corePlugin.workspacesDesc"),
  version: "1.0.0",

  onload(app) {
    ownedWorkspace = app.workspace;
    registerWorkspacesCommands(app);
  },

  onunload() {
    if (ownedWorkspace?.state.get().modal === "workspaces") ownedWorkspace.closeModal();
  },
};
