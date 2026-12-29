import type { GeodePlugin } from "@core/plugins";
import { pagePreviewEnabled, setPagePreviewEnabled } from "@core/hover";
import { t } from "@core/i18n";

/**
 * Issue #70 — Page preview as a real built-in plugin.
 *
 * The plugin manager is the single source of truth for the enabled flag; the
 * hover controller keeps reading `pagePreviewEnabled`. The plugin lifecycle is
 * the ONLY writer of that store after boot, so the Core-plugins toggle and the
 * Page-preview settings-section toggle cannot drift apart.
 */
export const pagePreviewPlugin: GeodePlugin = {
  id: "page-preview",
  name: () => t("settings.pagePreviewHeading"),
  description: () => t("settings.pagePreviewDesc"),
  version: "1.0.0",

  onload() {
    setPagePreviewEnabled(true);
  },

  onunload() {
    setPagePreviewEnabled(false);
  },

  onUserEnable() {
    // onload already enabled the store; keep the explicit hook for direct
    // "enable with userAction" callers and future async setup.
    setPagePreviewEnabled(true);
  },
};

/**
 * Issue #262: hover previews default OFF, so only an explicit
 * `geode.pagePreviewEnabled=true` opt-in is restored on first boot after
 * pluginification. main.tsx seeds the plugin's initial enabled flag from this
 * value; afterwards the plugin registry owns it.
 */
export function pagePreviewInitiallyEnabled(): boolean {
  return pagePreviewEnabled.get();
}
