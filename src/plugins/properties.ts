import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerPropertiesCommands } from "@features/allproperties/propertiesCommands";

/**
 * Issue #70 — Properties as a real built-in plugin.
 *
 * Owns both the all-properties and file-properties right-sidebar panels and
 * their two commands. The panels stay shell-hosted; the AppHandle Proxy tracks
 * the command disposers, so disable() unregisters them and re-enable() cannot
 * duplicate an id.
 */
export const propertiesPlugin: GeodePlugin = {
  id: "properties",
  name: () => t("settings.corePlugin.properties"),
  description: () => t("settings.corePlugin.propertiesDesc"),
  version: "1.0.0",

  onload(app) {
    registerPropertiesCommands(app);
  },
};
