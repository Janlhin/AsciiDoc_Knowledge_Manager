/**
 * Issue #70 — the reference-check feature owns its command contribution.
 *
 * `tools:reference-check` keeps its id and name; only the owner moved from
 * App.tsx's shared core-command effect to this registrar, called by the
 * `ref-check` builtin plugin's onload. The registrar is shared-shape: a full
 * GeodeApp and the PluginManager AppHandle both satisfy it, so the plugin can
 * register the command without a cast. The AppHandle Proxy tracks the disposer,
 * so disable() unregisters the command and a repeated enable() cannot duplicate
 * it.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { runReferenceCheck } from "@core/referenceReportRunner";

export type RefCheckApp = Pick<GeodeApp, "vault" | "metadata" | "workspace" | "commands">;

/** Register the reference-check command set. Returns disposers tracked by the plugin handle. */
export function registerRefCheckCommands(app: RefCheckApp): Array<() => void> {
  return [
    app.commands.register({
      // T-070: resolve every reference against the index into the charter
      // three states, then focus the singleton check view. Async by nature
      // (reads every note).
      id: "tools:reference-check",
      name: () => t("cmd.referenceCheck"),
      callback: () => {
        app.workspace.openReferenceCheck();
        void runReferenceCheck(app);
      },
    }),
  ];
}
