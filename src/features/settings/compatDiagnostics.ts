/**
 * Issue #480 — pure formatting helpers behind the compatibility diagnostics
 * panel (Settings → Plugin management → Compatibility diagnostics).
 *
 * Kept free of React so the grouping / Markdown export can be unit-tested
 * directly. The Markdown output deliberately stays in English with raw status
 * values and API ids: it is meant to be pasted into a GitHub issue.
 */
import type { GapEntry, ObsidianPluginReport } from "@app/AppContext";

export interface CompatGapScopeGroup {
  scope: string;
  gaps: GapEntry[];
}

export interface CompatPluginSummary {
  total: number;
  enabled: number;
  disabled: number;
  failed: number;
  skipped: number;
}

/** Group gaps by scope, preserving first-seen scope order and per-scope order. */
export function groupGapsByScope(gaps: readonly GapEntry[]): CompatGapScopeGroup[] {
  const groups = new Map<string, GapEntry[]>();
  for (const gap of gaps) {
    const list = groups.get(gap.scope);
    if (list) list.push(gap);
    else groups.set(gap.scope, [gap]);
  }
  return [...groups.entries()].map(([scope, entries]) => ({ scope, gaps: entries }));
}

/** Count this run's plugin load report by status. */
export function summarizePluginReport(
  report: readonly ObsidianPluginReport[],
): CompatPluginSummary {
  const summary: CompatPluginSummary = {
    total: report.length,
    enabled: 0,
    disabled: 0,
    failed: 0,
    skipped: 0,
  };
  for (const entry of report) summary[entry.status] += 1;
  return summary;
}

/** Escape a table cell: pipes must not split columns, newlines must not split rows. */
function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Render this run's plugin status and gap log as issue-ready Markdown. */
export function formatCompatDiagnosticsMarkdown(
  report: readonly ObsidianPluginReport[],
  gaps: readonly GapEntry[],
): string {
  const summary = summarizePluginReport(report);
  const lines: string[] = [];
  lines.push("### ADKM compatibility diagnostics");
  lines.push("");
  lines.push(
    `Plugins: ${summary.total} (enabled ${summary.enabled}, disabled ${summary.disabled}, ` +
      `failed ${summary.failed}, skipped ${summary.skipped}) · API gaps: ${gaps.length}`,
  );
  lines.push("");
  lines.push("#### Plugin status");
  lines.push("");
  if (report.length === 0) {
    lines.push("_No plugins loaded in this run._");
  } else {
    lines.push("| Plugin | Status | Detail | Warnings |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of report) {
      const warnings = [entry.minAppWarning, entry.permissionWarning]
        .filter((w): w is string => typeof w === "string" && w.length > 0)
        .join("; ");
      lines.push(
        `| ${cell(entry.id)} | ${entry.status} | ${cell(entry.detail ?? "")} | ${cell(warnings)} |`,
      );
    }
  }
  lines.push("");
  lines.push("#### API gaps by scope");
  lines.push("");
  const groups = groupGapsByScope(gaps);
  if (groups.length === 0) {
    lines.push("_No API gaps hit in this run._");
  } else {
    for (const group of groups) {
      lines.push(`##### ${cell(group.scope)} (${group.gaps.length})`);
      lines.push("");
      lines.push("| API | Detail |");
      lines.push("| --- | --- |");
      for (const gap of group.gaps) lines.push(`| ${cell(gap.api)} | ${cell(gap.detail ?? "")} |`);
      lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
