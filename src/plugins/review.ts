import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerReviewCommands } from "@features/review/reviewCommands";

/**
 * Issue #470 — spaced-repetition review queue as a real builtin plugin.
 *
 * The ReviewPanel stays shell-hosted; the plugin owns `review:open-due` and
 * gates its left-sidebar ribbon entry + panel mount (App degrades a persisted
 * `review` left panel when the plugin is disabled). Its settings row is
 * default-off so a vault that does not use review attributes is never touched
 * or surfaced: no note is rewritten unless the user rates it.
 */
export const reviewPlugin: GeodePlugin = {
  id: "review",
  name: () => t("settings.corePlugin.review"),
  description: () => t("settings.corePlugin.reviewDesc"),
  version: "1.0.0",

  onload(app) {
    registerReviewCommands(app);
  },
};
