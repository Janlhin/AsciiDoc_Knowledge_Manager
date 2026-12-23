import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import type { Workspace } from "@core/workspace";
import { registerRecoveryCommands } from "@features/recovery/recoveryCommands";

/**
 * Issue #70 — file-recovery as a real builtin plugin.
 *
 * The plugin owns the `editor:file-recovery` command; the AppHandle Proxy tracks
 * its disposer, so disable() unregisters it and re-enable() cannot duplicate
 * it. The RecoveryModal remains shell-hosted: the shell only mounts it while
 * this plugin is enabled, and onunload closes it if it was open at disable
 * time, so nothing lingers on screen after a toggle off.
 *
 * Snapshot recording itself lives in @core/snapshots and stays always-on; this
 * plugin owns only the command and the recovery modal surface.
 */
let ownedWorkspace: Workspace | undefined;

export const fileRecoveryPlugin: GeodePlugin = {
  id: "file-recovery",
  name: () => t("settings.corePlugin.fileRecovery"),
  description: () => t("settings.corePlugin.fileRecoveryDesc"),
  version: "1.0.0",

  onload(app) {
    ownedWorkspace = app.workspace;
    registerRecoveryCommands(app);
  },

  onunload() {
    if (ownedWorkspace?.state.get().modal === "recovery") ownedWorkspace.closeModal();
  },
};
