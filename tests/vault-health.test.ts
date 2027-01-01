// @vitest-environment jsdom
/**
 * Issue #384 — vault health summary card + report export (CSV/JSON/Markdown)
 * + optional startup status-bar hint.
 *
 * All assertions are written before the implementation (TDD RED → GREEN).
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { INCLUDE_CYCLE_MESSAGE_PREFIX, type AuditReport } from "@core/audit/docAudit";
import type { ReferenceReport } from "@core/referenceReport";
import type { GraphNode } from "@core/types";
import { Store } from "@core/store";
import {
  VAULT_HEALTH_DIGEST_INTERVAL_DAYS,
  buildVaultHealthDigest,
  exportVaultHealthDigest,
  formatVaultHealthCsv,
  formatVaultHealthJson,
  formatVaultHealthMarkdown,
  getLastVaultHealthDigestAt,
  maybeShowStartupDigestHint,
  recordVaultHealthDigestAt,
  setVaultHealthDigestOnStartup,
  shouldShowStartupDigestHint,
  vaultHealthDigestOnStartup,
  vaultHealthStartupHint,
} from "@core/vaultHealth";
import { VaultHealthView } from "@features/vaulthealth/VaultHealthView";
import { registerVaultHealthCommands, runVaultHealthDigest } from "@features/vaulthealth/vaultHealthCommands";

vi.mock("@core/referenceReportRunner", () => ({ runReferenceCheck: vi.fn(async () => null) }));
vi.mock("@core/audit/docAuditRunner", () => ({ runDocAudit: vi.fn(async () => null) }));
vi.mock("@core/export", () => ({ saveTextFile: vi.fn(async () => "saved" as const) }));

import { saveTextFile } from "@core/export";
import { runDocAudit } from "@core/audit/docAuditRunner";
import { runReferenceCheck } from "@core/referenceReportRunner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function sampleReferenceReport(): ReferenceReport {
  return {
    filesScanned: 4,
    byStatus: { resolved: 2, broken: 1, "anchor-missing": 1, unresolved: 1 },
    byFormat: { md: 3, adoc: 1, txt: 0, rst: 0, djot: 0 },
    byReason: {
      missing: 2, ambiguous: 0, attribute: 1, rejected: 0, dynamic: 0,
      anchor: 1, "incomplete-target": 0,
    },
    entries: [
      {
        path: "a.md", sourceLine: 3, target: "missing.md", kind: "wikilink",
        status: "broken", reason: "missing", from: 10, to: 20, excerpt: "[[missing]]",
      },
      {
        path: "b.adoc", sourceLine: 7, target: "c.adoc#nope", kind: "xref", syntax: "xref",
        status: "anchor-missing", reason: "anchor", from: 30, to: 45,
      },
      {
        path: "d.adoc", sourceLine: 2, target: "xref:{undefined}", kind: "xref", syntax: "xref",
        status: "unresolved", reason: "attribute", from: 5, to: 20,
      },
      {
        path: "a.md", sourceLine: 1, target: "c.md", kind: "wikilink",
        status: "resolved", reason: "missing", from: 0, to: 8,
      },
    ],
  };
}

function sampleAuditReport(): AuditReport {
  return {
    filesScanned: 4,
    generatedAt: 1_700_000_000_000,
    bySeverity: { error: 2, warning: 1, info: 0 },
    byCategory: {
      terminology: 0, "broken-link": 0, "broken-xref": 0, "broken-include": 2,
      "heading-skip": 0, "frontmatter-missing": 1, structure: 0, punctuation: 0,
    },
    issues: [
      {
        path: "c.adoc", category: "broken-include", severity: "error",
        line: 4, column: 1, from: 20,
        message: `${INCLUDE_CYCLE_MESSAGE_PREFIX}a.adoc → b.adoc → a.adoc`,
        excerpt: "include::a.adoc[]",
      },
      {
        path: "d.adoc", category: "broken-include", severity: "error",
        line: 9, column: 1, from: 40,
        message: "include 目标「gone.adoc」在库中不存在",
        excerpt: "include::gone.adoc[]",
      },
      {
        path: "a.md", category: "frontmatter-missing", severity: "warning",
        line: 1, column: 1, from: 0,
        message: "缺少必填元数据字段「title」",
        excerpt: "# Title",
      },
    ],
  };
}

function sampleGraphNodes(): GraphNode[] {
  return [
    { id: "a.md", label: "a", resolved: true, degree: 0 },
    { id: "c.md", label: "c", resolved: true, degree: 1 },
    { id: "unresolved:ghost", label: "ghost", resolved: false, degree: 0 },
  ];
}

describe("buildVaultHealthDigest (#384)", () => {
  it("aggregates broken/unresolved/orphans/audit warnings/include cycles from current reports only", () => {
    const digest = buildVaultHealthDigest({
      referenceReport: sampleReferenceReport(),
      docAuditReport: sampleAuditReport(),
      graphNodes: sampleGraphNodes(),
      generatedAt: 1_700_000_000_000,
    });
    expect(digest.generatedAt).toBe(1_700_000_000_000);
    expect(digest.filesScanned).toBe(4);
    expect(digest.counts).toEqual({
      broken: 2,          // broken + anchor-missing
      unresolved: 1,
      orphans: 1,         // resolved degree-0 notes only
      auditWarnings: 3,   // all doc-audit issues
      includeCycles: 1,   // only cycle issues
    });
    expect(digest.rows.filter((r) => r.metric === "broken").map((r) => r.path))
      .toEqual(["a.md", "b.adoc"]);
    expect(digest.rows.filter((r) => r.metric === "unresolved").map((r) => r.message))
      .toEqual(["xref:{undefined}"]);
    expect(digest.rows.filter((r) => r.metric === "orphans")).toEqual([
      { metric: "orphans", path: "a.md", line: 0, status: "orphan", message: "a.md" },
    ]);
    expect(digest.rows.filter((r) => r.metric === "includeCycles").map((r) => r.path))
      .toEqual(["c.adoc"]);
  });

  it("is pure and handles missing reports without throwing", () => {
    const first = buildVaultHealthDigest({ generatedAt: 0 });
    expect(first.counts).toEqual({
      broken: 0, unresolved: 0, orphans: 0, auditWarnings: 0, includeCycles: 0,
    });
    expect(first.rows).toEqual([]);
    expect(buildVaultHealthDigest({ generatedAt: 0 })).toEqual(first);
  });
});

describe("export formats (#384)", () => {
  const digest = buildVaultHealthDigest({
    referenceReport: sampleReferenceReport(),
    docAuditReport: sampleAuditReport(),
    graphNodes: sampleGraphNodes(),
    generatedAt: 1_700_000_000_000,
  });

  it("JSON round-trips the exact digest (counts + rows)", () => {
    const json = formatVaultHealthJson(digest);
    expect(JSON.parse(json)).toEqual(digest);
  });

  it("CSV lists every current report row with counts matching the digest", () => {
    const csv = formatVaultHealthCsv(digest);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("metric,path,line,status,message");
    expect(lines.length - 1).toBe(digest.rows.length);
    expect(csv).toContain("broken,a.md,3,broken,missing.md");
    expect(csv).toContain("unresolved,d.adoc,2,unresolved,xref:{undefined}");
    expect(csv).toContain("includeCycles,c.adoc,4,error,include 循环引用：a.adoc → b.adoc → a.adoc");
  });

  it("Markdown renders the same counts and every detail row", () => {
    const md = formatVaultHealthMarkdown(digest);
    expect(md).toContain("| broken | 2 |");
    expect(md).toContain("| unresolved | 1 |");
    expect(md).toContain("| orphans | 1 |");
    expect(md).toContain("| auditWarnings | 3 |");
    expect(md).toContain("| includeCycles | 1 |");
    for (const row of digest.rows) {
      expect(md).toContain(`| ${row.metric} | ${row.path} | ${row.line} |`);
    }
  });

  it("exportVaultHealthDigest selects the right filename and content", () => {
    const csv = exportVaultHealthDigest(digest, "csv");
    const json = exportVaultHealthDigest(digest, "json");
    const md = exportVaultHealthDigest(digest, "markdown");
    expect(csv.suggestedName).toBe("vault-health-digest.csv");
    expect(json.suggestedName).toBe("vault-health-digest.json");
    expect(md.suggestedName).toBe("vault-health-digest.md");
    expect(csv.content).toBe(formatVaultHealthCsv(digest));
    expect(json.content).toBe(formatVaultHealthJson(digest));
    expect(md.content).toBe(formatVaultHealthMarkdown(digest));
  });
});

describe("vaultHealthDigestOnStartup (#384)", () => {
  beforeEach(() => {
    localStorage.clear();
    vaultHealthStartupHint.set(null);
    vaultHealthDigestOnStartup.set(false);
  });
  afterEach(() => {
    localStorage.clear();
    vaultHealthStartupHint.set(null);
    vaultHealthDigestOnStartup.set(false);
  });

  it("defaults to false and persists changes", () => {
    expect(vaultHealthDigestOnStartup.get()).toBe(false);
    setVaultHealthDigestOnStartup(true);
    expect(vaultHealthDigestOnStartup.get()).toBe(true);
    expect(localStorage.getItem("geode.vaultHealthDigestOnStartup")).toBe("true");
  });

  it("shows the hint only when enabled and more than N days past the last digest", () => {
    const day = 86_400_000;
    const now = 1_700_000_000_000;
    expect(shouldShowStartupDigestHint({ enabled: false, lastDigestAt: null, now })).toBe(false);
    expect(shouldShowStartupDigestHint({ enabled: true, lastDigestAt: null, now })).toBe(true);
    expect(shouldShowStartupDigestHint({
      enabled: true, lastDigestAt: now - 3 * day, now,
      intervalDays: VAULT_HEALTH_DIGEST_INTERVAL_DAYS,
    })).toBe(false);
    expect(shouldShowStartupDigestHint({
      enabled: true, lastDigestAt: now - 8 * day, now,
      intervalDays: VAULT_HEALTH_DIGEST_INTERVAL_DAYS,
    })).toBe(true);
  });

  it("maybeShowStartupDigestHint only writes a status-bar hint (never a modal)", () => {
    setVaultHealthDigestOnStartup(true);
    recordVaultHealthDigestAt(1_000_000);
    expect(maybeShowStartupDigestHint(1_000_000 + 9 * 86_400_000)).toBe(true);
    expect(vaultHealthStartupHint.get()).toContain(String(VAULT_HEALTH_DIGEST_INTERVAL_DAYS));
    expect(getLastVaultHealthDigestAt()).toBe(1_000_000);
  });
});

describe("VaultHealthView + command (#384)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    vi.clearAllMocks();
    vaultHealthStartupHint.set(null);
    recordVaultHealthDigestAt(0);
  });

  function makeApp() {
    return {
      vault: { read: vi.fn(), getIndexableFiles: vi.fn(() => []), getFiles: vi.fn(() => []) },
      metadata: { revision: new Store(0), getGraph: vi.fn(() => ({ nodes: sampleGraphNodes(), edges: [] })) },
      workspace: {
        referenceReport: new Store<ReferenceReport | null>(sampleReferenceReport()),
        docAuditReport: new Store<AuditReport | null>(sampleAuditReport()),
        openReferenceCheck: vi.fn(),
        openGraph: vi.fn(),
        openDocAudit: vi.fn(),
        openVaultHealth: vi.fn(),
      },
      commands: { register: vi.fn((cmd) => { void cmd; return () => {}; }) },
    } as never;
  }

  it("renders one card with all five counts and navigates to the corresponding views", async () => {
    const app = makeApp();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(VaultHealthView)));
    });

    for (const [key, count] of [
      ["broken", "2"], ["unresolved", "1"], ["orphans", "1"],
      ["auditWarnings", "3"], ["includeCycles", "1"],
    ] as const) {
      const btn = host!.querySelector(`[data-testid="vault-health-metric-${key}"]`);
      expect(btn, key).not.toBeNull();
      expect(btn!.textContent).toContain(count);
    }

    await act(async () => {
      (host!.querySelector('[data-testid="vault-health-metric-broken"]') as HTMLButtonElement).click();
      (host!.querySelector('[data-testid="vault-health-metric-unresolved"]') as HTMLButtonElement).click();
      (host!.querySelector('[data-testid="vault-health-metric-orphans"]') as HTMLButtonElement).click();
      (host!.querySelector('[data-testid="vault-health-metric-auditWarnings"]') as HTMLButtonElement).click();
      (host!.querySelector('[data-testid="vault-health-metric-includeCycles"]') as HTMLButtonElement).click();
    });
    const ws = (app as { workspace: Record<string, ReturnType<typeof vi.fn>> }).workspace;
    expect(ws.openReferenceCheck).toHaveBeenCalledTimes(2);
    expect(ws.openGraph).toHaveBeenCalledTimes(1);
    expect(ws.openDocAudit).toHaveBeenCalledTimes(2);
  });

  it("exports CSV/JSON/Markdown whose contents match the rendered reports", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const app = makeApp();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(VaultHealthView)));
    });

    for (const fmt of ["csv", "json", "markdown"] as const) {
      await act(async () => {
        (host!.querySelector(`[data-testid="vault-health-export-${fmt}"]`) as HTMLButtonElement).click();
      });
    }
    const calls = vi.mocked(saveTextFile).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls.map(([, opts]) => opts.suggestedName)).toEqual([
      "vault-health-digest.csv", "vault-health-digest.json", "vault-health-digest.md",
    ]);
    expect(calls[0][0]).toBe(formatVaultHealthCsv(buildVaultHealthDigest({
      referenceReport: sampleReferenceReport(),
      docAuditReport: sampleAuditReport(),
      graphNodes: sampleGraphNodes(),
    })));
    expect(JSON.parse(calls[1][0]).counts).toEqual({
      broken: 2, unresolved: 1, orphans: 1, auditWarnings: 3, includeCycles: 1,
    });
    expect(calls[2][0]).toBe(formatVaultHealthMarkdown(buildVaultHealthDigest({
      referenceReport: sampleReferenceReport(),
      docAuditReport: sampleAuditReport(),
      graphNodes: sampleGraphNodes(),
    })));
    vi.mocked(Date.now).mockRestore();
  });

  it("registers tools:vault-health-digest and refreshes reports read-only", async () => {
    const app = makeApp();
    const disposers = registerVaultHealthCommands(app);
    expect(disposers).toHaveLength(1);
    const cmd = vi.mocked((app as { commands: { register: ReturnType<typeof vi.fn> } }).commands.register)
      .mock.calls[0][0];
    expect(cmd.id).toBe("tools:vault-health-digest");
    cmd.callback();
    expect((app as { workspace: { openVaultHealth: ReturnType<typeof vi.fn> } }).workspace.openVaultHealth)
      .toHaveBeenCalledTimes(1);
    expect(runReferenceCheck).toHaveBeenCalledTimes(1);
    expect(runDocAudit).toHaveBeenCalledTimes(1);

    const digest = await runVaultHealthDigest(app);
    expect(digest.counts.broken).toBe(2);
    expect(getLastVaultHealthDigestAt()).toBeGreaterThan(0);
    expect(vaultHealthStartupHint.get()).toBeNull();
  });
});
