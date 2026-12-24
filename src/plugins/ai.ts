import { t } from "@core/i18n";
import type { GeodePlugin } from "@core/plugins";
import { registerAiCommands } from "@features/ai/aiCommands";

/**
 * Issue #70 — AI assistant as a real built-in plugin.
 *
 * The AiPanel remains shell-hosted; the plugin owns its two commands (open the
 * panel, proofread the active note). The AppHandle Proxy tracks the command
 * disposers, so disable() unregisters them and re-enable() cannot duplicate an
 * id. The panel releases its in-flight request on unmount.
 */
export const aiPlugin: GeodePlugin = {
  id: "ai",
  name: () => t("settings.corePlugin.ai"),
  description: () => t("settings.corePlugin.aiDesc"),
  version: "1.0.0",

  onload(app) {
    registerAiCommands(app);
  },
};
