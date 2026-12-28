/**
 * Issue #70 — enablement gate for the attachment builtin plugin.
 *
 * The PluginManager is the single source of truth for whether the attachment
 * feature (read-only preview tabs + the insert-attachment command) is
 * available. Feature/app components read `app.plugins.isEnabled(ATTACHMENT_PLUGIN_ID)`;
 * this helper keeps the id in one place and defaults to enabled when the manager
 * is absent (unit tests mount views with a minimal fake app that has no plugins).
 */
import type { PluginManager } from "@core/plugins";

/** Compiled-in plugin id for the attachment preview + insert-attachment command. */
export const ATTACHMENT_PLUGIN_ID = "attachment";

/** True when the attachment plugin is enabled; true when the manager is unavailable. */
export function isAttachmentEnabled(
  plugins: Pick<PluginManager, "isEnabled"> | undefined,
): boolean {
  return plugins?.isEnabled(ATTACHMENT_PLUGIN_ID) ?? true;
}
