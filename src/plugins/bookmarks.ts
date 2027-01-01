import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerBookmarksCommands } from "@features/bookmarks/bookmarksCommands";

/**
 * Issue #70 — Bookmarks as a real builtin plugin.
 *
 * The BookmarksPanel remains shell-hosted; the plugin owns the bookmark command
 * set (file / heading / block / unbookmark / all-tabs / bookmark-search /
 * read-later / show panel). onload receives the PluginManager AppHandle, whose `commands.register`
 * Proxy tracks the disposer, so disable() unregisters the commands and a
 * repeated enable() cannot duplicate an id. The core bookmarks store
 * (`@core/bookmarks`) keeps living at boot; this plugin only owns the UI surface.
 */
export const bookmarksPlugin: GeodePlugin = {
  id: "bookmarks",
  name: () => t("cmdSource.bookmarks"),
  description: () => t("settings.corePlugin.bookmarksDesc"),
  version: "1.0.0",

  onload(app) {
    registerBookmarksCommands(app);
  },
};
