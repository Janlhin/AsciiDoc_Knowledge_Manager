/**
 * Issue #70 — the bilingual-align feature owns its command contribution.
 *
 * `tools:bilingual-align` keeps its id and name; only the owner moved from
 * App.tsx's shared core-command effect to this registrar, called by the
 * `bilingual-align` builtin plugin's onload. The registrar is shared-shape: a
 * full GeodeApp and the PluginManager AppHandle both satisfy it, so the plugin
 * can register the command without a cast. The AppHandle Proxy tracks the
 * disposer, so disable() unregisters the command and a repeated enable() cannot
 * duplicate it.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";
import { runBilingualAlign } from "@core/audit/bilingualAlignRunner";

export type BilingualAlignApp = Pick<GeodeApp, "vault" | "workspace" | "commands">;

/** Register the bilingual-align command set. Returns disposers tracked by the plugin handle. */
export function registerBilingualAlignCommands(app: BilingualAlignApp): Array<() => void> {
  return [
    app.commands.register({
      // T-066: pair bilingual documents and compare versions / heading
      // counts / section structure / line counts, then focus the singleton
      // alignment view. Async by nature (reads every note).
      id: "tools:bilingual-align",
      name: () => t("cmd.bilingualAlign"),
      callback: () => {
        app.workspace.openBilingualAlign();
        void runBilingualAlign(app);
      },
    }),
  ];
}
