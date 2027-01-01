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
 * Issue #403 — capability denial audit log.
 * Earlier, a refused capability call only overwrote the plugin's single
 * `lastError`, so the history of who tried which capability and when was lost.
 * This module keeps a timestamped, bounded ring of denials in localStorage:
 *  - entries persist under `geode.pluginDenialLog` and survive restarts;
 *  - the cap is the user setting `geode.pluginDenialLogMax` (default 200);
 *    exceeding (or lowering) it drops the oldest entries first;
 *  - `pluginDenialLog` / `pluginDenialLogMax` are `Store`s so the Settings UI
 *    re-renders on new denials or configuration changes.
 * Storage is defensive: corrupted payloads, non-numeric limits and malformed
 * entries are dropped/fallback instead of throwing, and a missing localStorage
 * only keeps the session-local copy.
import { PLUGIN_PERMISSIONS, type PluginPermission } from "./pluginPermissions";
import type { PluginSource } from "./plugins";
/** localStorage key holding the denial entries (JSON array, oldest first). */
export const PLUGIN_DENIAL_LOG_KEY = "geode.pluginDenialLog";
/** localStorage key holding the entry cap (plain integer string). */
export const PLUGIN_DENIAL_LOG_MAX_KEY = "geode.pluginDenialLogMax";
/** Default cap when the setting is absent or invalid. */
export const DEFAULT_PLUGIN_DENIAL_LOG_MAX = 200;
/** Smallest allowed cap. */
export const MIN_PLUGIN_DENIAL_LOG_MAX = 1;
/** Largest allowed cap (bounds the localStorage payload). */
export const PLUGIN_DENIAL_LOG_MAX_CAP = 1000;
/** Why a capability call was refused. */
export type PluginDenialReason = "undeclared" | "revoked";
/** One refused capability call. */
export interface PluginDenialEntry {
  /** Epoch milliseconds of the refusal. */
  at: number;
  pluginId: string;
  /** Display name snapshot at denial time (for plugins later removed). */
  pluginName?: string;
  source: PluginSource;
  permission: PluginPermission;
  reason: PluginDenialReason;
/** Input accepted by `recordPluginDenial` (timestamp is filled when omitted). */
export type PluginDenialInput = Omit<PluginDenialEntry, "at"> & { at?: number };
const PLUGIN_SOURCES: ReadonlySet<string> = new Set<PluginSource>(["builtin", "external", "obsidian"]);
const PLUGIN_PERMISSION_SET: ReadonlySet<string> = new Set<string>(PLUGIN_PERMISSIONS);
const DENIAL_REASONS: ReadonlySet<string> = new Set<PluginDenialReason>(["undeclared", "revoked"]);
function safeGetItem(key: string): string | null {
    return localStorage.getItem(key);
    return null;
function safeSetItem(key: string, value: string): void {
    localStorage.setItem(key, value);
    /* storage unavailable — the in-memory Store stays the session copy */
 * Normalize a raw/configured cap: non-numeric or non-finite values fall back
 * to the default, fractions are truncated and the result is clamped to
 * [MIN_PLUGIN_DENIAL_LOG_MAX, PLUGIN_DENIAL_LOG_MAX_CAP].
  let numeric: number;
  if (typeof value === "number") numeric = value;
  else if (typeof value === "string") {
    if (value.trim() === "") return DEFAULT_PLUGIN_DENIAL_LOG_MAX;
    numeric = Number(value);
  } else return DEFAULT_PLUGIN_DENIAL_LOG_MAX;
  if (!Number.isFinite(numeric)) return DEFAULT_PLUGIN_DENIAL_LOG_MAX;
  const truncated = Math.trunc(numeric);
  if (truncated < MIN_PLUGIN_DENIAL_LOG_MAX) return MIN_PLUGIN_DENIAL_LOG_MAX;
  if (truncated > PLUGIN_DENIAL_LOG_MAX_CAP) return PLUGIN_DENIAL_LOG_MAX_CAP;
  return truncated;
function readStoredMax(): number {
  const raw = safeGetItem(PLUGIN_DENIAL_LOG_MAX_KEY);
  if (raw === null) return DEFAULT_PLUGIN_DENIAL_LOG_MAX;
  return normalizePluginDenialLogMax(raw);
function parseDenialEntry(value: unknown): PluginDenialEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const at = raw["at"];
  const pluginId = raw["pluginId"];
  const source = raw["source"];
  const permission = raw["permission"];
  const reason = raw["reason"];
  const pluginName = raw["pluginName"];
  if (typeof at !== "number" || !Number.isFinite(at) || at < 0) return null;
  if (typeof pluginId !== "string" || pluginId.length === 0) return null;
  if (typeof source !== "string" || !PLUGIN_SOURCES.has(source)) return null;
  if (typeof permission !== "string" || !PLUGIN_PERMISSION_SET.has(permission)) return null;
  if (typeof reason !== "string" || !DENIAL_REASONS.has(reason)) return null;
  if (pluginName !== undefined && typeof pluginName !== "string") return null;
  return {
    at,
    pluginId,
    ...(pluginName !== undefined ? { pluginName } : {}),
    source: source as PluginSource,
    permission: permission as PluginPermission,
    reason: reason as PluginDenialReason,
  };
function readStoredLog(max: number): PluginDenialEntry[] {
  const raw = safeGetItem(PLUGIN_DENIAL_LOG_KEY);
  if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: PluginDenialEntry[] = [];
    for (const item of parsed) {
      const entry = parseDenialEntry(item);
      if (entry) entries.push(entry);
    return entries.slice(-max);
    return [];
function persistLog(entries: readonly PluginDenialEntry[]): void {
  safeSetItem(PLUGIN_DENIAL_LOG_KEY, JSON.stringify(entries));
/** Current configured cap (`geode.pluginDenialLogMax`, default 200). */
export const pluginDenialLogMax = new Store<number>(readStoredMax());
/** Recorded denials, oldest first. */
export const pluginDenialLog = new Store<readonly PluginDenialEntry[]>(
  readStoredLog(pluginDenialLogMax.get()),
);
 * Persist a new cap, trimming the stored log when it is over the new limit.
 * Returns the normalized value actually applied.
export function setPluginDenialLogMax(value: number): number {
  const max = normalizePluginDenialLogMax(value);
  pluginDenialLogMax.set(max);
  safeSetItem(PLUGIN_DENIAL_LOG_MAX_KEY, String(max));
  const current = pluginDenialLog.get();
  if (current.length > max) {
    const trimmed = current.slice(-max);
    persistLog(trimmed);
    pluginDenialLog.set(trimmed);
  return max;
/** Restore the default cap (200), persist it and trim entries above it. */
export function resetPluginDenialLogMax(): number {
  return setPluginDenialLogMax(DEFAULT_PLUGIN_DENIAL_LOG_MAX);
/** Append one refusal (timestamp defaults to now), trimming to the cap. */
export function recordPluginDenial(input: PluginDenialInput): PluginDenialEntry {
  const entry: PluginDenialEntry = {
    ...input,
    at: input.at ?? Date.now(),
  };
  const max = pluginDenialLogMax.get();
  const next = [...pluginDenialLog.get(), entry].slice(-max);
  persistLog(next);
  pluginDenialLog.set(next);
  return entry;
/** One-click clear: drop every recorded denial (persisted as an empty log). */
export function clearPluginDenialLog(): void {
  persistLog([]);
  pluginDenialLog.set([]);
/** Stable local `YYYY-MM-DD HH:mm:ss` timestamp for audit log rows. */
export function formatPluginDenialTime(at: number): string {
  const date = new Date(at);
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
