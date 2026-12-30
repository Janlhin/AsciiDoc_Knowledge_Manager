/**
 * Issue #70 — the doc-audit feature owns its command contribution.
 *
 * `tools:doc-audit` keeps its id and name; only the owner moved from App.tsx's
 * shared core-command effect to this registrar, called by the `doc-audit`
 * builtin plugin's onload. The registrar is shared-shape: a full GeodeApp and
 * the PluginManager AppHandle both satisfy it, so the plugin can register the
 * command without a cast. The AppHandle Proxy tracks the disposer, so
 * disable() unregisters the command and a repeated enable() cannot duplicate it.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { runDocAudit } from "@core/audit/docAuditRunner";

export type DocAuditApp = Pick<GeodeApp, "vault" | "metadata" | "workspace" | "commands">;

/** Register the doc-audit command set. Returns disposers tracked by the plugin handle. */
export function registerDocAuditCommands(app: DocAuditApp): Array<() => void> {
  return [
    app.commands.register({
      // T-046: scan the vault against documentation conventions, then focus
      // the singleton result view. Async by nature (reads every note).
      id: "tools:doc-audit",
      name: () => t("cmd.docAudit"),
      callback: () => {
        app.workspace.openDocAudit();
        void runDocAudit(app);
      },
    }),
  ];
}
