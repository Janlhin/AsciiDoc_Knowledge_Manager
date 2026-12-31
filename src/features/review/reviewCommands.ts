/**
 * Issue #470 — the review feature owns its command contribution.
 *
 * `review:open-due` opens the left-sidebar review panel listing notes whose
 * due attribute is today or earlier. Registered only while the `review`
 * builtin plugin is enabled (default off); the plugin's AppHandle Proxy tracks
 * the disposer, so disable() removes the command and re-enable cannot
 * duplicate its id.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type ReviewCommandsApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerReviewCommands(app: ReviewCommandsApp): Array<() => void> {
  return [
    app.commands.register({
      id: "review:open-due",
      name: () => t("cmd.reviewOpenDue"),
      callback: () => app.workspace.setLeftPanel("review"),
    }),
  ];
}
