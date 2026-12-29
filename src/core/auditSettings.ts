/**
 * Persisted document-audit configuration — the single config shared by the
 * vault audit runner and the AI proofreader.
 *
 * Storage reuses the existing localStorage-backed Store pattern (same channel
 * as the appearance / switcher settings); no second storage is introduced.
 * The pure engine (`docAudit.ts`) stays I/O-free: this module owns the read,
 * the write and the observable, and hands a plain `AuditConfig` to both
 * consumers.
 */
import { Store } from "./store";
import {
  mergeAuditConfig,
  type AuditCategory,
  type AuditConfig,
} from "@core/audit/docAudit";

const STORAGE_KEY = "geode.auditConfig";

/** Read the stored config, falling back to defaults on any missing/corrupt
 *  value. Runs inside a try/catch so a non-DOM (test) context never throws. */
function readStoredConfig(): AuditConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return mergeAuditConfig();
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return mergeAuditConfig();
    return mergeAuditConfig(parsed as Partial<AuditConfig>);
  } catch {
    return mergeAuditConfig();
  }
}

function persist(cfg: AuditConfig): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* storage unavailable — keep the session-only copy */
  }
}

/** Observable current config. Reactive: settings UI and consumers read it. */
export const auditConfigStore = new Store<AuditConfig>(readStoredConfig());

/** Current shared audit config (plain snapshot, never the Store itself). */
export function getAuditConfig(): AuditConfig {
  return auditConfigStore.get();
}

/** Merge a partial patch into the stored config and persist it. */
export function updateAuditConfig(patch: Partial<AuditConfig>): AuditConfig {
  const next = mergeAuditConfig({ ...auditConfigStore.get(), ...patch });
  auditConfigStore.set(next);
  persist(next);
  return next;
}

/** Toggle one rule category on/off; every other setting keeps its current value. */
export function setAuditRuleEnabled(category: AuditCategory, enabled: boolean): void {
  const current = auditConfigStore.get();
  updateAuditConfig({ rules: { ...current.rules, [category]: enabled } });
}
