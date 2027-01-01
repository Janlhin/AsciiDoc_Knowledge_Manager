/**
 * Issue #388 — centralized persisted settings skeleton for the AsciiDoc
 * completion / links / audit / switcher batch.
 *
 * Follows the existing localStorage-backed Store + setter pattern in
 * `core/appearance.ts`: reads are tolerant (missing/corrupt values fall back
 * to the documented default, numeric values clamp into their range), writes
 * are best-effort so a storage-less environment stays session-local.
 *
 * The feature bodies are tracked by their own issues; this module only owns
 * the shared keys, defaults, validation and observable stores.
 */
import { Store } from "./store";

export type AdocInsertLinkSyntax = "xref" | "xref-short" | "link-macro";

export const ADOC_COMPLETION_MAX_ITEMS_RANGE = { min: 10, max: 200 } as const;
export const RECENT_FILES_WINDOW_DAYS_RANGE = { min: 0, max: 365 } as const;
export const SWITCHER_MAX_RESULTS_RANGE = { min: 10, max: 500 } as const;

const LINK_SYNTAXES: readonly AdocInsertLinkSyntax[] = ["xref", "xref-short", "link-macro"];

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

function persistBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable — session-only */
  }
}

function clampInt(raw: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(raw)));
}

function readNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? clampInt(n, min, max) : fallback;
  } catch {
    return fallback;
  }
}

function persistNumber(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable — session-only */
  }
}

function readEnum<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  try {
    const raw = localStorage.getItem(key);
    return raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

function persistString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — session-only */
  }
}

/* ---------------- Editor: AsciiDoc completion ---------------- */

const ADOC_COMPLETION_ENABLED_KEY = "geode.adocCompletionEnabled";
/** Master switch for AsciiDoc xref / attribute / anchor completion. Default ON. */
export const adocCompletionEnabled = new Store<boolean>(readBool(ADOC_COMPLETION_ENABLED_KEY, true));
export function setAdocCompletionEnabled(on: boolean): void {
  adocCompletionEnabled.set(on);
  persistBool(ADOC_COMPLETION_ENABLED_KEY, on);
}

const ADOC_COMPLETION_MAX_ITEMS_KEY = "geode.adocCompletionMaxItems";
/** Upper bound on completion candidates (10–200). Default 40. */
export const adocCompletionMaxItems = new Store<number>(
  readNumber(ADOC_COMPLETION_MAX_ITEMS_KEY, 40, ADOC_COMPLETION_MAX_ITEMS_RANGE.min, ADOC_COMPLETION_MAX_ITEMS_RANGE.max),
);
export function setAdocCompletionMaxItems(n: number): void {
  const clamped = clampInt(n, ADOC_COMPLETION_MAX_ITEMS_RANGE.min, ADOC_COMPLETION_MAX_ITEMS_RANGE.max);
  adocCompletionMaxItems.set(clamped);
  persistNumber(ADOC_COMPLETION_MAX_ITEMS_KEY, clamped);
}

const ADOC_COMPLETION_RANK_BY_RECENT_KEY = "geode.adocCompletionRankByRecent";
/** Rank candidates by recent use. Default ON. */
export const adocCompletionRankByRecent = new Store<boolean>(readBool(ADOC_COMPLETION_RANK_BY_RECENT_KEY, true));
export function setAdocCompletionRankByRecent(on: boolean): void {
  adocCompletionRankByRecent.set(on);
  persistBool(ADOC_COMPLETION_RANK_BY_RECENT_KEY, on);
}

/* ---------------- Files & links ---------------- */

const ADOC_INSERT_LINK_SYNTAX_KEY = "geode.adocInsertLinkSyntax";
/** Syntax emitted when inserting a link into an AsciiDoc note. Default `xref`. */
export const adocInsertLinkSyntax = new Store<AdocInsertLinkSyntax>(
  readEnum(ADOC_INSERT_LINK_SYNTAX_KEY, "xref", LINK_SYNTAXES),
);
export function setAdocInsertLinkSyntax(syntax: string): void {
  const next: AdocInsertLinkSyntax =
    (LINK_SYNTAXES as readonly string[]).includes(syntax)
      ? (syntax as AdocInsertLinkSyntax)
      : "xref";
  adocInsertLinkSyntax.set(next);
  persistString(ADOC_INSERT_LINK_SYNTAX_KEY, next);
}

const ADOC_ATTRIBUTE_HEADER_AS_PROPERTIES_KEY = "geode.adocAttributeHeaderAsProperties";
/** Properties panel reads/writes `:name: value` header attributes. Default ON. */
export const adocAttributeHeaderAsProperties = new Store<boolean>(
  readBool(ADOC_ATTRIBUTE_HEADER_AS_PROPERTIES_KEY, true),
);
export function setAdocAttributeHeaderAsProperties(on: boolean): void {
  adocAttributeHeaderAsProperties.set(on);
  persistBool(ADOC_ATTRIBUTE_HEADER_AS_PROPERTIES_KEY, on);
}

const AUDIT_RESPECT_EXCLUDED_FILES_KEY = "geode.auditRespectExcludedFiles";
/** Apply `excludedFiles` to document audit and refcheck as well. Default ON. */
export const auditRespectExcludedFiles = new Store<boolean>(readBool(AUDIT_RESPECT_EXCLUDED_FILES_KEY, true));
export function setAuditRespectExcludedFiles(on: boolean): void {
  auditRespectExcludedFiles.set(on);
  persistBool(AUDIT_RESPECT_EXCLUDED_FILES_KEY, on);
}

/* ---------------- Doc audit ---------------- */

const AUDIT_REQUIRED_ATTRIBUTES_FOR_ADOC_KEY = "auditRequiredAttributesForAdoc";
/** Required fields check inspects AsciiDoc header attributes. Default ON. */
export const auditRequiredAttributesForAdoc = new Store<boolean>(
  readBool(AUDIT_REQUIRED_ATTRIBUTES_FOR_ADOC_KEY, true),
);
export function setAuditRequiredAttributesForAdoc(on: boolean): void {
  auditRequiredAttributesForAdoc.set(on);
  persistBool(AUDIT_REQUIRED_ATTRIBUTES_FOR_ADOC_KEY, on);
}

/* ---------------- Sidebar ---------------- */

const RECENT_FILES_WINDOW_DAYS_KEY = "geode.recentFilesWindowDays";
/** Recently modified panel window in days; 0 disables it. Default 14. */
export const recentFilesWindowDays = new Store<number>(
  readNumber(RECENT_FILES_WINDOW_DAYS_KEY, 14, RECENT_FILES_WINDOW_DAYS_RANGE.min, RECENT_FILES_WINDOW_DAYS_RANGE.max),
);
export function setRecentFilesWindowDays(days: number): void {
  const clamped = clampInt(days, RECENT_FILES_WINDOW_DAYS_RANGE.min, RECENT_FILES_WINDOW_DAYS_RANGE.max);
  recentFilesWindowDays.set(clamped);
  persistNumber(RECENT_FILES_WINDOW_DAYS_KEY, clamped);
}

const RIGHT_PANEL_AUTO_FOLLOW_ACTIVE_FILE_KEY = "geode.rightPanelAutoFollowActiveFile";
/** Right panel follows the active file on tab switch. Default ON (pin one side when OFF). */
export const rightPanelAutoFollowActiveFile = new Store<boolean>(
  readBool(RIGHT_PANEL_AUTO_FOLLOW_ACTIVE_FILE_KEY, true),
);
export function setRightPanelAutoFollowActiveFile(on: boolean): void {
  rightPanelAutoFollowActiveFile.set(on);
  persistBool(RIGHT_PANEL_AUTO_FOLLOW_ACTIVE_FILE_KEY, on);
}

/* ---------------- Quick switcher ---------------- */

const SWITCHER_ANCHOR_MODE_ENABLED_KEY = "geode.switcherAnchorModeEnabled";
/** Enable `@` anchor mode in Quick Switcher. Default ON. */
export const switcherAnchorModeEnabled = new Store<boolean>(readBool(SWITCHER_ANCHOR_MODE_ENABLED_KEY, true));
export function setSwitcherAnchorModeEnabled(on: boolean): void {
  switcherAnchorModeEnabled.set(on);
  persistBool(SWITCHER_ANCHOR_MODE_ENABLED_KEY, on);
}

const SWITCHER_MAX_RESULTS_KEY = "geode.switcherMaxResults";
/** Result cap replacing the hardcoded `CAP` in switcherSearch.ts (10–500). Default 100. */
export const switcherMaxResults = new Store<number>(
  readNumber(SWITCHER_MAX_RESULTS_KEY, 100, SWITCHER_MAX_RESULTS_RANGE.min, SWITCHER_MAX_RESULTS_RANGE.max),
);
export function setSwitcherMaxResults(n: number): void {
  const clamped = clampInt(n, SWITCHER_MAX_RESULTS_RANGE.min, SWITCHER_MAX_RESULTS_RANGE.max);
  switcherMaxResults.set(clamped);
  persistNumber(SWITCHER_MAX_RESULTS_KEY, clamped);
}

/* ---------------- Startup ---------------- */

const VAULT_HEALTH_DIGEST_ON_STARTUP_KEY = "geode.vaultHealthDigestOnStartup";
/** Subtle status-bar vault health digest after startup. Default OFF. */
export const vaultHealthDigestOnStartup = new Store<boolean>(
  readBool(VAULT_HEALTH_DIGEST_ON_STARTUP_KEY, false),
);
export function setVaultHealthDigestOnStartup(on: boolean): void {
  vaultHealthDigestOnStartup.set(on);
  persistBool(VAULT_HEALTH_DIGEST_ON_STARTUP_KEY, on);
}
