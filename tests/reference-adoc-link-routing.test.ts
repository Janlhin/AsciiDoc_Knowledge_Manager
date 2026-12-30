/**
 * #322 regression — AsciiDoc `link:` / `xref:` path resolution must agree with
 * what the product actually resolves on click, never reporting a resolvable
 * link as `broken`.
 *
 * Real-world failure pattern (synthetic fixture mirroring the vault shape, no
 * private note contents): percent-encoded folder/file names (`10%20Standard`,
 * `%E4%B9%A6...`) and bare filenames resolved by basename were reported broken
 * because `buildReferenceReport` routed `link-macro` through `resolveXref`
 * (which neither URL-decodes nor falls back to the app's `resolveByKind`) and
 * discarded `resolveByKind` whenever `DocResolution` was non-null.
 */
import { describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { MetadataIndex, parseDocument } from "@core/metadata";
import { buildReferenceReport } from "@core/referenceReport";
import type { LinkRefStatus } from "@core/types";

async function setupVault(seed: Record<string, string>) {
  const events = new EventBus();
  const vault = new Vault(new MemoryVaultAdapter(seed), events);
  await vault.refreshTree();
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  return { vault, metadata };
}

describe("#322 report vs product resolver agreement", () => {
  const seed = {
    "10 Standard/10a Governance/Repository_Mandate.adoc": "= Repository Mandate\n\n== Sec\n",
    "10 Standard/10b Rule/Rule_A.adoc": "= Rule A\n",
    "10 Standard/10e Tracker/Backlog.adoc": "= Backlog\n",
    "30 Knowledge/书目索引.adoc": "= 书目索引\n",
    "Readme.adoc": [
      "= Root Readme",
      "",
      "link:10%20Standard/10a%20Governance/Repository_Mandate.adoc[规范]",
      "link:10%20Standard/10b%20Rule/Rule_A.adoc[规则]",
      "link:Rule_A.adoc[裸文件名规则]",
      "link:%E4%B9%A6%E7%9B%AE%E7%B4%A2%E5%BC%95.adoc[书目]",
      "xref:10%20Standard/10e%20Tracker/Backlog.adoc[待办]",
      "link:10%20Standard/10a%20Governance/Repository_Mandate.adoc#sec[带锚点]",
      "link:ghost-missing.adoc[真断链]",
      "link:{missing_attr}/x.adoc[属性未定义]",
      "link:10%20Standard/[目录链接]",
      "link:20%20Personal/[不存在的目录链接]",
    ].join("\n") + "\n",
    "10 Standard/10a Governance/Repository_Mandate.adoc.bak-note.md": "# Backup\n",
  };

  it("never reports a link broken when the app's resolver opens an existing file", async () => {
    const { metadata } = await setupVault(seed);
    const files = Object.keys(seed);
    const notes = Object.entries(seed).map(([p, content]) => ({
      path: p,
      content,
      meta: parseDocument(p, content),
    }));
    const report = buildReferenceReport(notes, {
      resolveByKind: (link, fromPath) => metadata.resolveByKind(link, fromPath),
      files,
    });

    const rootEntries = report.entries.filter((e) => e.path === "Readme.adoc");
    const byTarget = (t: string) => rootEntries.find((e) => e.target === t)!;

    // Every resolvable link target resolves to `resolved` (or at least not `broken`
    // when an anchor gate applies). None of the plain no-anchor links below carry
    // anchors, so they must be `resolved`.
    const validTargets = [
      "10%20Standard/10a%20Governance/Repository_Mandate.adoc",
      "10%20Standard/10b%20Rule/Rule_A.adoc",
      "Rule_A.adoc",
      "%E4%B9%A6%E7%9B%AE%E7%B4%A2%E5%BC%95.adoc",
      "10%20Standard/10e%20Tracker/Backlog.adoc",
    ];
    for (const t of validTargets) {
      expect(byTarget(t)?.status, `expected ${t} resolved`).toBe("resolved");
    }

    // Global invariant: zero false-broken entries across the entire report.
    const falseBroken = rootEntries.filter(
      (e) =>
        e.status === ("broken" satisfies LinkRefStatus) &&
        metadata.resolveByKind(
          { target: e.target, kind: e.kind, from: e.from, to: e.to, syntax: e.syntax },
          e.path,
        ) !== null,
    );
    expect(falseBroken).toEqual([]);

    // Genuine missing file still broken; undefined attribute still unresolved.
    expect(byTarget("ghost-missing.adoc")?.status).toBe("broken");
    expect(byTarget("{missing_attr}/x.adoc")?.status).toBe("unresolved");
  });

  it("getGraph does not mint unresolved ghost notes for links to existing folders", async () => {
    const { metadata } = await setupVault(seed);
    const g = metadata.getGraph();
    const ghostIds = g.nodes.filter((n) => !n.resolved).map((n) => n.id);
    // Existing folder `10 Standard` linked via `link:10%20Standard/` must not create a ghost.
    expect(ghostIds.some((id) => id.toLowerCase().includes("10%20standard") || id.toLowerCase().includes("10 standard"))).toBe(false);
    // Non-existent folder link may still be reported unresolved/broken (not silently swallowed).
    expect(ghostIds.some((id) => id.toLowerCase().includes("20%20personal") || id.toLowerCase().includes("20 personal"))).toBe(true);
  });
});
