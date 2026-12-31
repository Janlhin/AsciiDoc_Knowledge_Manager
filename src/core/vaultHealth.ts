/**
 * Issue #384 — vault health digest: pure read-only aggregation over the
 * reports already produced by RefCheck / DocAudit / Graph, plus CSV / JSON /
 * Markdown export and the optional startup status-bar hint.
 *
 * No vault I/O, no writes: every input is plain data handed in by the caller
 * (the command/view layer owns the vault + metadata singletons). All three
 * export formats are derived from the very same {@link VaultHealthDigest}
 * object, so the exported content always matches the currently shown report.
 */
import { INCLUDE_CYCLE_MESSAGE_PREFIX, type AuditReport } from "./audit/docAudit";
import { t, type I18nKey } from "./i18n";
import type { ReferenceReport } from "./referenceReport";
import { Store } from "./store";
import type { GraphNode } from "./types";

export type VaultHealthMetricKey =
  | "broken"
  | "unresolved"
  | "orphans"
  | "auditWarnings"
  | "includeCycles";

/** Main-area singleton view each metric card links to. */
export type VaultHealthTarget = "refcheck" | "graph" | "docaudit";

export interface VaultHealthMetric {
  key: VaultHealthMetricKey;
  labelKey: I18nKey;
  target: VaultHealthTarget;
}

/** Fixed order of the five cards in the summary panel and the exports. */
export const VAULT_HEALTH_METRICS: readonly VaultHealthMetric[] = [
  { key: "broken", labelKey: "vaultHealth.metric.broken", target: "refcheck" },
  { key: "unresolved", labelKey: "vaultHealth.metric.unresolved", target: "refcheck" },
  { key: "orphans", labelKey: "vaultHealth.metric.orphans", target: "graph" },
  { key: "auditWarnings", labelKey: "vaultHealth.metric.auditWarnings", target: "docaudit" },
  { key: "includeCycles", labelKey: "vaultHealth.metric.includeCycles", target: "docaudit" },
];

export interface VaultHealthRow {
  metric: VaultHealthMetricKey;
  path: string;
  /** 1-based line in the source note; 0 for note-level entries (orphans). */
  line: number;
  /** Reference status, audit severity, or "orphan". */
  status: string;
  /** Reference target, audit message, or orphan note path. */
  message: string;
}

export interface VaultHealthDigest {
  generatedAt: number;
  filesScanned: number;
  counts: Record<VaultHealthMetricKey, number>;
  rows: VaultHealthRow[];
}

export interface VaultHealthInput {
  referenceReport?: ReferenceReport | null;
  docAuditReport?: AuditReport | null;
  /** Global graph nodes (from `metadata.getGraph()`). */
  graphNodes?: readonly GraphNode[];
  generatedAt?: number;
}

function emptyCounts(): Record<VaultHealthMetricKey, number> {
  return { broken: 0, unresolved: 0, orphans: 0, auditWarnings: 0, includeCycles: 0 };
}

/**
 * Build the digest from the current reports. `broken` folds the two confirmed
 * broken verdicts (`broken` + `anchor-missing`), matching the charter's
 * three-state boundary where `anchor-missing` is a confirmed absent anchor.
 * `auditWarnings` counts every doc-audit issue; `includeCycles` is the subset
 * carrying the cycle message so the two counts stay consistent with DocAuditView.
 */
export function buildVaultHealthDigest(input: VaultHealthInput): VaultHealthDigest {
  const rows: VaultHealthRow[] = [];
  const ref = input.referenceReport;
  if (ref) {
    for (const e of ref.entries) {
      if (e.status === "broken" || e.status === "anchor-missing") {
        rows.push({ metric: "broken", path: e.path, line: e.sourceLine, status: e.status, message: e.target });
      } else if (e.status === "unresolved") {
        rows.push({ metric: "unresolved", path: e.path, line: e.sourceLine, status: e.status, message: e.target });
      }
    }
  }
  for (const node of input.graphNodes ?? []) {
    if (node.resolved && node.degree === 0) {
      rows.push({ metric: "orphans", path: node.id, line: 0, status: "orphan", message: node.id });
    }
  }
  const audit = input.docAuditReport;
  if (audit) {
    for (const it of audit.issues) {
      rows.push({
        metric: "auditWarnings", path: it.path, line: it.line,
        status: it.severity, message: `[${it.category}] ${it.message}`,
      });
      if (it.category === "broken-include" && it.message.startsWith(INCLUDE_CYCLE_MESSAGE_PREFIX)) {
        rows.push({
          metric: "includeCycles", path: it.path, line: it.line,
          status: it.severity, message: it.message,
        });
      }
    }
  }
  // Counts are derived from rows so no format can ever disagree with the detail list.
  const counts = emptyCounts();
  for (const row of rows) counts[row.metric] += 1;
  return {
    generatedAt: input.generatedAt ?? Date.now(),
    filesScanned: ref?.filesScanned ?? audit?.filesScanned ?? 0,
    counts,
    rows,
  };
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** RFC 4180 CSV: one header + one line per detail row. */
export function formatVaultHealthCsv(digest: VaultHealthDigest): string {
  const header = "metric,path,line,status,message";
  const lines = digest.rows.map((r) =>
    [r.metric, r.path, String(r.line), r.status, r.message].map(csvCell).join(","),
  );
  return [header, ...lines].join("\n") + "\n";
}

/** Complete digest as pretty-printed JSON (counts + rows, lossless). */
export function formatVaultHealthJson(digest: VaultHealthDigest): string {
  return JSON.stringify(digest, null, 2) + "\n";
}

function mdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Markdown summary table + one detail table for all rows. */
export function formatVaultHealthMarkdown(digest: VaultHealthDigest): string {
  const lines: string[] = [
    "# Vault health digest",
    "",
    `Generated at: ${new Date(digest.generatedAt).toISOString()}`,
    `Files scanned: ${digest.filesScanned}`,
    "",
    "| metric | count |",
    "| --- | ---: |",
  ];
  for (const metric of VAULT_HEALTH_METRICS) {
    lines.push(`| ${metric.key} | ${digest.counts[metric.key]} |`);
  }
  lines.push("", "| metric | path | line | status | message |", "| --- | --- | ---: | --- | --- |");
  for (const r of digest.rows) {
    lines.push(
      `| ${mdCell(r.metric)} | ${mdCell(r.path)} | ${r.line} | ${mdCell(r.status)} | ${mdCell(r.message)} |`,
    );
  }
  return lines.join("\n") + "\n";
}

export type VaultHealthExportFormat = "csv" | "json" | "markdown";

export interface VaultHealthExportFile {
  content: string;
  suggestedName: string;
  filterName: string;
  extensions: string[];
}

/** Pick the formatter + save-dialog metadata for one export format. */
export function exportVaultHealthDigest(
  digest: VaultHealthDigest,
  format: VaultHealthExportFormat,
): VaultHealthExportFile {
  if (format === "csv") {
    return {
      content: formatVaultHealthCsv(digest),
      suggestedName: "vault-health-digest.csv",
      filterName: "CSV",
      extensions: ["csv"],
    };
  }
  if (format === "json") {
    return {
      content: formatVaultHealthJson(digest),
      suggestedName: "vault-health-digest.json",
      filterName: "JSON",
      extensions: ["json"],
    };
  }
  return {
    content: formatVaultHealthMarkdown(digest),
    suggestedName: "vault-health-digest.md",
    filterName: "Markdown",
    extensions: ["md"],
  };
}

/* ---------------- optional startup status-bar hint ---------------- */

/** Days between startup hints once the setting is enabled. */
export const VAULT_HEALTH_DIGEST_INTERVAL_DAYS = 7;
const SETTING_KEY = "geode.vaultHealthDigestOnStartup";
const LAST_DIGEST_KEY = "geode.lastVaultHealthDigestAt";

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
  } catch {
    return fallback;
  }
}

/** `vaultHealthDigestOnStartup` — default OFF; status-bar hint only, no modal. */
export const vaultHealthDigestOnStartup = new Store<boolean>(readBool(SETTING_KEY, false));

export function setVaultHealthDigestOnStartup(on: boolean): void {
  vaultHealthDigestOnStartup.set(on);
  try {
    localStorage.setItem(SETTING_KEY, String(on));
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Timestamp of the last digest run, or null when never run / unreadable. */
export function getLastVaultHealthDigestAt(): number | null {
  try {
    const raw = localStorage.getItem(LAST_DIGEST_KEY);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function recordVaultHealthDigestAt(at: number = Date.now()): void {
  try {
    localStorage.setItem(LAST_DIGEST_KEY, String(at));
  } catch {
    /* storage unavailable — hint remains session-local */
  }
}

/** Pure due-check: enabled AND (never digested OR older than `intervalDays`). */
export function shouldShowStartupDigestHint(args: {
  enabled: boolean;
  lastDigestAt: number | null;
  now: number;
  intervalDays?: number;
}): boolean {
  if (!args.enabled) return false;
  const days = args.intervalDays ?? VAULT_HEALTH_DIGEST_INTERVAL_DAYS;
  if (args.lastDigestAt === null) return true;
  return args.now - args.lastDigestAt > days * 86_400_000;
}

/** Session-only status-bar hint text; null = no hint. */
export const vaultHealthStartupHint = new Store<string | null>(null);

/**
 * Called once on startup. When enabled and due, writes a gentle hint string
 * for the status bar — never opens a modal and never writes into the vault.
 * Returns whether a hint was raised.
 */
export function maybeShowStartupDigestHint(now: number = Date.now()): boolean {
  if (!shouldShowStartupDigestHint({
    enabled: vaultHealthDigestOnStartup.get(),
    lastDigestAt: getLastVaultHealthDigestAt(),
    now,
  })) return false;
  vaultHealthStartupHint.set(
    t("vaultHealth.startupHint", { days: VAULT_HEALTH_DIGEST_INTERVAL_DAYS }),
  );
  return true;
}
