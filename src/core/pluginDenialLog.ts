/**
 * Issue #405 (settings batch 2) — plugin capability denial audit-log cap.
 *
 * `geode.pluginDenialLogMax` bounds how many capability-denial entries the audit
 * log keeps (default 200). The audit log and Settings → Plugins viewer are
 * tracked by the plugin permission log issue; this module owns the single
 * persisted setting skeleton and its tolerant normalization.
 */
import { Store } from "./store";

const STORAGE_KEY = "geode.pluginDenialLogMax";

export const PLUGIN_DENIAL_LOG_MAX_DEFAULT = 200;

/** Non-negative whole number; anything unreadable falls back to 200. */
export function normalizePluginDenialLogMax(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return PLUGIN_DENIAL_LOG_MAX_DEFAULT;
  return Math.max(0, Math.round(n));
}

function readPluginDenialLogMax(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === null ? PLUGIN_DENIAL_LOG_MAX_DEFAULT : normalizePluginDenialLogMax(raw);
  } catch {
    return PLUGIN_DENIAL_LOG_MAX_DEFAULT;
  }
}

export const pluginDenialLogMax = new Store<number>(readPluginDenialLogMax());

export function setPluginDenialLogMax(value: number): void {
  const next = normalizePluginDenialLogMax(value);
  pluginDenialLogMax.set(next);
  try {
    localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
    /* storage unavailable — session-only */
  }
}
