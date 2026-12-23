import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerTagsCommands } from "@features/tags/tagsCommands";

/**
 * Issue #70 — Tags as a real built-in plugin.
 *
 * The TagsPanel remains shell-hosted; the plugin owns only its command. onload
 * receives the PluginManager AppHandle, whose `commands.register` Proxy tracks
 * the disposer, so disable() unregisters the command and re-enable() cannot
 * duplicate it. The panel releases its own subscriptions on unmount.
 */
export const tagsPlugin: GeodePlugin = {
  id: "tags",
  name: () => t("settings.corePlugin.tags"),
  description: () => t("settings.corePlugin.tagsDesc"),
  version: "1.0.0",

  onload(app) {
    registerTagsCommands(app);
  },
};
