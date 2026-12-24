/**
 * Issue #70 — Tags owns its command contribution.
 *
 * `app:show-tags` keeps its id; only the owner moved from App.tsx's shared
 * core-command effect into this registrar, called by the `tags` builtin plugin.
 * The TagsPanel remains shell-hosted.
 */
import type { GeodeApp } from "@app/AppContext";
import { t } from "@core/i18n";

export type TagsApp = Pick<GeodeApp, "workspace" | "commands">;

export function registerTagsCommands(app: TagsApp): Array<() => void> {
  return [
    app.commands.register({
      id: "app:show-tags",
      name: () => t("cmd.showTags"),
      callback: () => app.workspace.setRightPanel("tags"),
    }),
  ];
}
