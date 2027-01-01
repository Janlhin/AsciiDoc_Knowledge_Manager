/**
 * Issue #480 — pure helpers behind the compatibility diagnostics panel:
 * scope grouping, status summary and the issue-ready Markdown export.
 */
import { describe, expect, it } from "vitest";
import type { GapEntry, ObsidianPluginReport } from "@app/AppContext";
import {
  formatCompatDiagnosticsMarkdown,
  groupGapsByScope,
  summarizePluginReport,
} from "@features/settings/compatDiagnostics";

const gaps: GapEntry[] = [
  { scope: "Vault", api: "Vault.createFolder", detail: "not implemented" },
  { scope: "dataview", api: "Plugin.registerView" },
  { scope: "Vault", api: "Vault.trash", detail: "stubbed" },
  { scope: "dataview", api: "Workspace.getLeaf", detail: "returns null" },
];

const report: ObsidianPluginReport[] = [
  { id: "dataview", status: "enabled" },
  { id: "templater", status: "failed", detail: "boom" },
  { id: "calendar", status: "disabled" },
  { id: "skipped-one", status: "skipped", detail: "not consented to load" },
];

describe("groupGapsByScope (#480)", () => {
  it("groups gaps by scope preserving first-seen scope and entry order", () => {
    const groups = groupGapsByScope(gaps);
    expect(groups.map((g) => g.scope)).toEqual(["Vault", "dataview"]);
    expect(groups[0]?.gaps.map((g) => g.api)).toEqual(["Vault.createFolder", "Vault.trash"]);
    expect(groups[1]?.gaps.map((g) => g.api)).toEqual(["Plugin.registerView", "Workspace.getLeaf"]);
  });

  it("returns an empty list for no gaps", () => {
    expect(groupGapsByScope([])).toEqual([]);
  });
});

describe("summarizePluginReport (#480)", () => {
  it("counts each load status", () => {
    expect(summarizePluginReport(report)).toEqual({
      total: 4,
      enabled: 1,
      disabled: 1,
      failed: 1,
      skipped: 1,
    });
  });

  it("returns zero counts for an empty report", () => {
    expect(summarizePluginReport([])).toEqual({
      total: 0,
      enabled: 0,
      disabled: 0,
      failed: 0,
      skipped: 0,
    });
  });
});

describe("formatCompatDiagnosticsMarkdown (#480)", () => {
  it("renders plugin status rows and scope-grouped API gaps as Markdown tables", () => {
    const md = formatCompatDiagnosticsMarkdown(report, gaps);
    expect(md).toContain("### ADKM compatibility diagnostics");
    expect(md).toContain(
      "Plugins: 4 (enabled 1, disabled 1, failed 1, skipped 1) · API gaps: 4",
    );
    expect(md).toContain("| Plugin | Status | Detail | Warnings |");
    expect(md).toContain("| dataview | enabled |  |  |");
    expect(md).toContain("| templater | failed | boom |  |");
    expect(md).toContain("| skipped-one | skipped | not consented to load |  |");

    const vaultIndex = md.indexOf("##### Vault (2)");
    const dataviewIndex = md.indexOf("##### dataview (2)");
    expect(vaultIndex).toBeGreaterThan(-1);
    expect(dataviewIndex).toBeGreaterThan(vaultIndex);
    expect(md).toContain("| Vault.createFolder | not implemented |");
    expect(md).toContain("| Plugin.registerView |  |");
    expect(md.slice(0, vaultIndex)).toContain("| dataview | enabled |");
  });

  it("includes minAppVersion and permission warnings on the plugin row", () => {
    const md = formatCompatDiagnosticsMarkdown(
      [
        {
          id: "templater",
          status: "enabled",
          minAppWarning: "requires app 1.5.0 (ADKM reports 1.4.0)",
          permissionWarning: "unknown plugin permission: shell",
        },
      ],
      [],
    );
    expect(md).toContain(
      "| templater | enabled |  | requires app 1.5.0 (ADKM reports 1.4.0); unknown plugin permission: shell |",
    );
  });

  it("escapes pipes and newlines so cells cannot break the table", () => {
    const md = formatCompatDiagnosticsMarkdown(
      [{ id: "plug|in", status: "failed", detail: "line1\nline2" }],
      [{ scope: "a|b", api: "api|x", detail: "d|e" }],
    );
    expect(md).toContain("| plug\\|in | failed | line1 line2 |  |");
    expect(md).toContain("##### a\\|b (1)");
    expect(md).toContain("| api\\|x | d\\|e |");
  });

  it("uses explicit placeholders for an empty report and empty gap log", () => {
    const md = formatCompatDiagnosticsMarkdown([], []);
    expect(md).toContain(
      "Plugins: 0 (enabled 0, disabled 0, failed 0, skipped 0) · API gaps: 0",
    );
    expect(md).toContain("_No plugins loaded in this run._");
    expect(md).toContain("_No API gaps hit in this run._");
  });
});
