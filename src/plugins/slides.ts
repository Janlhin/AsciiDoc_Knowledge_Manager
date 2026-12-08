import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerSlidesCommands } from "@features/slides/slidesCommands";

/**
 * Issue #70 — third batch: slides contributes its own command.
 *
 * onload receives the PluginManager AppHandle; the commands.register Proxy
 * tracks the disposer, so disable() removes `slides:start` and re-enable()
 * cannot duplicate it. The SlidesOverlay modal remains mounted by the shell.
 */
export const slidesPlugin: GeodePlugin = {
  id: "slides",
  name: () => t("cmdSource.slides"),
  description: () => t("settings.corePlugin.slidesDesc"),
  version: "1.0.0",

  onload(app) {
    registerSlidesCommands(app);
  },
};
