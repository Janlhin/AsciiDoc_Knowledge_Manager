/**
 * Issue #265 — Syntax guide owns its command contribution.
 *
 * `app:show-syntax-guide` opens the right-sidebar syntax reference pane; the
 * command stays registered only while the syntax-guide plugin is enabled.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type SyntaxGuideApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerSyntaxGuideCommands(app: SyntaxGuideApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-syntax-guide",
      name: () => t("cmd.showSyntaxGuide"),
      callback: () => app.workspace.setRightPanel("syntax-guide"),
    }),
  ];
}
