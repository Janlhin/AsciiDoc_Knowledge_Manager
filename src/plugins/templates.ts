import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerTemplateCommands } from "@features/palette/templateCommands";

/**
 * Issue #70 — third batch: templates contributes both of its commands.
 *
 * `editor:insert-template` and `app:new-note-from-template` keep their ids
 * and available()/mode-handoff semantics. onload gets the PluginManager
 * AppHandle; both registrations are tracked by its Proxy, so disable()
 * unregisters both and re-enable() cannot duplicate them. No dependency on
 * the note-composer plugin: the shared template core is import-only.
 */
export const templatesPlugin: GeodePlugin = {
  id: "templates",
  name: () => t("settings.templates"),
  description: () => t("settings.corePlugin.templatesDesc"),
  version: "1.0.0",

  onload(app) {
    registerTemplateCommands(app);
  },
};
