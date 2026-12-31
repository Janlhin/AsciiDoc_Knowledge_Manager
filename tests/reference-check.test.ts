// @vitest-environment jsdom
/**
 * T-070: three-state reference check (charter §5.1, D-14 A / D-15 A / D-19 B /
 * D-20 B). Pins the contract:
 *
 *  - resolved / broken / unresolved classification, per the charter §5.1 conditions;
 *  - undefined attribute and include escape-root resolve to `unresolved`;
 *  - A5: anchor existence is judged against the target model. A present anchor
 *    resolves; a missing anchor on a complete, exact model is `broken`
 *    (`anchor-missing`); an incomplete/approximate model stays `unresolved`
 *    (`incomplete-target`) and is never confirmed missing. The old D-20 B rule
 *    ("existing file + missing anchor = resolved") is superseded by this gate;
 *  - md / adoc / txt cross-format resolution; txt bodies never emit references;
 *  - one record per source location (same offsets reached twice are deduped);
 *  - `sourceLine` recorded at parse time (frontmatter + multi-line scenarios);
 *  - GraphEdge carries `kind: "broken"` only on edges to ghost targets;
 *  - negative: empty file, malformed syntax, unknown extension must not throw.
 *
 * The classifier and report builder are TS pure functions; the MetadataIndex
 * graph test only stubs the vault + events, no Tauri I/O.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { EventBus } from "@core/events";
import { Vault } from "@core/vault";
import { isIndexable } from "@core/parsers/indexable";
import { MetadataIndex, parseDocument, parseNote } from "@core/metadata";
import {
  buildReferenceReport,
  type ReferenceReport,
  type ReferenceReportNote,
} from "@core/referenceReport";
import { runReferenceCheck } from "@core/referenceReportRunner";
import { Store } from "@core/store";
import {
  classifyReferenceStatus,
  hasUnresolvedAttribute,
  includeEscapesVaultRoot,
} from "@core/referenceStatus";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function installTauriFlag(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g.__TAURI_INTERNALS__ = {};
}

async function makeVault(files: Record<string, string>): Promise<{
  vault: Vault;
  metadata: MetadataIndex;
}> {
  const events = new EventBus();
  const nodes = Object.entries(files).map(([path, content]) => {
    const name = path.split("/").pop() ?? path;
    const dot = name.lastIndexOf(".");
    return {
      kind: "file" as const,
      path,
      name,
      basename: dot > 0 ? name.slice(0, dot) : name,
      extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
      size: content.length,
      mtime: 1,
    };
  });
  const vault = {
    getFiles: () => nodes,
    getIndexableFiles: () => nodes.filter((n) => isIndexable(n.path)),
    read: async (p: string) => files[p] ?? "",
    getVaultPath: () => "C:\\FakeVault",
    fileExists: (p: string) => p in files,
  };
  const metadata = new MetadataIndex(vault as unknown as Vault, events);
  await metadata.rebuildAll();
  return { vault: vault as unknown as Vault, metadata };
}

function notesOf(files: Record<string, string>): ReferenceReportNote[] {
  return Object.entries(files).map(([path, content]) => ({
    path,
    content,
    meta: parseDocument(path, content),
  }));
}

function entriesOf(report: ReferenceReport) {
  return report.entries.map((e) => ({
    path: e.path,
    target: e.target,
    status: e.status,
    reason: e.reason,
    sourceLine: e.sourceLine,
    syntax: e.syntax,
  }));
}

const VAULT: Record<string, string> = {
  "existing.md": "# Existing\n",
  "existing-2.md": "# E2\n",
  "partial.adoc": "= Partial\n",
  "note.txt": "plain text body\n",
  "src.md": [
    "# Source",
    "",
    "[[Existing]]",
    "[[Missing]]",
    "[Existing](existing.md)",
    "[Ghost](ghost.md)",
    "[Plain text](note.txt)",
    "",
    "---",
    "title: front matter does not count as a link line",
    "---",
    "",
    "[[Existing]]",
  ].join("\n"),
  "doc.adoc": [
    "= Doc",
    "",
    "xref:existing.md[See]",
    "xref:ghost.adoc[No]",
    "xref:{undefined-attr}[No]",
    "xref:existing.md#missing-anchor[Anchor]",
    "link:existing.md[Go]",
    "include::partial.adoc[]",
    "include::ghost-partial.adoc[]",
    "include::../../escape.adoc[]",
  ].join("\n"),
};

beforeEach(() => {
  installTauriFlag();
  invoke.mockReset();
  invoke.mockImplementation(async () => []);
});

describe("T-070 classifier — pure three-state mapping", () => {
  it("resolves when a path resolves to an existing file", () => {
    expect(classifyReferenceStatus({ target: "existing.md", resolvedPath: "existing.md" })).toEqual({
      status: "resolved",
      reason: "missing",
    });
  });

  it("breaks when the resolver returns null for a plain path target", () => {
    expect(classifyReferenceStatus({ target: "ghost.md", resolvedPath: null }).status).toBe("broken");
  });

  it("marks an unresolved attribute as unresolved, not broken", () => {
    const r = classifyReferenceStatus({ target: "{undefined-attr}", resolvedPath: null });
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("attribute");
  });

  it("honours the docsAsCode resolution status directly", () => {
    const resolved = classifyReferenceStatus({
      target: "x",
      resolvedPath: null,
      docResolution: { status: "resolved", path: "existing.md" },
    });
    expect(resolved.status).toBe("resolved");

    const broken = classifyReferenceStatus({
      target: "x",
      resolvedPath: null,
      docResolution: { status: "broken", failure: "missing", path: null },
    });
    expect(broken.status).toBe("broken");

    const unresolved = classifyReferenceStatus({
      target: "x",
      resolvedPath: null,
      docResolution: { status: "unresolved", failure: "ambiguous", path: null, candidates: ["a", "b"] },
    });
    expect(unresolved.status).toBe("unresolved");
    expect(unresolved.reason).toBe("ambiguous");
  });

  it("detects a still-unsubstituted {attribute} placeholder", () => {
    expect(hasUnresolvedAttribute("xref:{spec}-ad")).toBe(true);
    expect(hasUnresolvedAttribute("plain.adoc")).toBe(false);
  });

  it("detects an include path escaping the vault root", () => {
    expect(includeEscapesVaultRoot("docs/page.adoc", "../../outside.adoc")).toBe(true);
    expect(includeEscapesVaultRoot("docs/page.adoc", "../other.adoc")).toBe(false);
    expect(includeEscapesVaultRoot("docs/page.adoc", "/absolute/root.adoc")).toBe(false);
  });

  it("A5: resolves when the anchor exists in the target", () => {
    const r = classifyReferenceStatus({
      target: "foo.adoc#sec",
      resolvedPath: "foo.adoc",
      anchorCheck: { anchor: "sec", exists: true, targetComplete: true, exactModel: true },
    });
    expect(r).toEqual({ status: "resolved", reason: "missing" });
  });

  it("A5: reports anchor-missing only on a complete, exact model that confirms absence", () => {
    const r = classifyReferenceStatus({
      target: "foo.adoc#sec",
      resolvedPath: "foo.adoc",
      anchorCheck: { anchor: "sec", exists: false, targetComplete: true, exactModel: true },
    });
    // PR #135: anchor-missing is its own status, distinct from a missing file.
    expect(r).toEqual({ status: "anchor-missing", reason: "anchor" });
  });

  it("A5: does not confirm missing when the target model is incomplete", () => {
    const r = classifyReferenceStatus({
      target: "foo.adoc#sec",
      resolvedPath: "foo.adoc",
      anchorCheck: { anchor: "sec", exists: false, targetComplete: false, exactModel: false },
    });
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("incomplete-target");
  });

  it("A5: unknown presence is incomplete-target, never broken", () => {
    const r = classifyReferenceStatus({
      target: "foo.adoc#sec",
      resolvedPath: "foo.adoc",
      anchorCheck: { anchor: "sec", exists: null, targetComplete: false, exactModel: false },
    });
    expect(r.status).toBe("unresolved");
    expect(r.reason).toBe("incomplete-target");
  });
});

describe("T-070 report engine — three states end to end", () => {
  it("resolves md wikilinks and markdown links to existing files", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const byTarget = entriesOf(report).filter((e) => e.path === "src.md");
    const resolved = byTarget.filter((e) => e.status === "resolved").map((e) => e.target);
    expect(resolved).toEqual(expect.arrayContaining(["Existing", "existing.md", "note.txt"]));
  });

  it("marks a missing md target as broken", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const missing = report.entries.find((e) => e.target === "Missing");
    expect(missing?.status).toBe("broken");
    const ghost = report.entries.find((e) => e.target === "ghost.md");
    expect(ghost?.status).toBe("broken");
  });

  it("resolves existing adoc xref / link / include targets", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const doc = report.entries.filter((e) => e.path === "doc.adoc");
    expect(doc.find((e) => e.target === "existing.md" && e.syntax === "xref")?.status).toBe("resolved");
    expect(doc.find((e) => e.target === "existing.md" && e.syntax === "link-macro")?.status).toBe("resolved");
    expect(doc.find((e) => e.target === "partial.adoc" && e.syntax === "include")?.status).toBe("resolved");
  });

  it("marks a missing adoc xref and include target as broken", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    expect(report.entries.find((e) => e.target === "ghost.adoc")?.status).toBe("broken");
    expect(report.entries.find((e) => e.target === "ghost-partial.adoc")?.status).toBe("broken");
  });

  it("classifies an undefined-attribute xref as unresolved", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const attr = report.entries.find((e) => e.target === "{undefined-attr}");
    expect(attr?.status).toBe("unresolved");
    expect(attr?.reason).toBe("attribute");
  });

  it("resolves an xref whose attribute is defined in the body before the link", async () => {
    const files: Record<string, string> = {
      "chapter.adoc": "= Chapter\n",
      "index.adoc": [
        "= Index",
        "",
        "Intro paragraph.",
        "",
        ":target: chapter.adoc",
        "xref:{target}[Go]",
      ].join("\n"),
    };
    const { metadata } = await makeVault(files);
    const report = buildReferenceReport(notesOf(files), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(files),
    });
    const resolved = report.entries.find((e) => e.path === "index.adoc");
    expect(resolved?.target).toBe("chapter.adoc");
    expect(resolved?.status).toBe("resolved");
    expect(report.byReason.attribute).toBe(0);
  });

  it("classifies an include escaping the root as unresolved", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const escape = report.entries.find((e) => e.target === "../../escape.adoc");
    expect(escape?.status).toBe("unresolved");
    expect(escape?.reason).toBe("rejected");
  });

  it("A5 gate: a missing anchor on an approximate Tier 1 model is unresolved, not confirmed anchor-missing", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const anchor = report.entries.find((e) => e.target === "existing.md#missing-anchor");
    // Tier 1 heading ids are approximate (exact:false), so the A5 gate cannot
    // confirm absence: unresolved / incomplete-target, never anchor-missing.
    expect(anchor?.status).toBe("unresolved");
    expect(anchor?.reason).toBe("incomplete-target");
  });

  it("records the parse-time source line, including past frontmatter", async () => {
    const { metadata } = await makeVault(VAULT);
    const report = buildReferenceReport(notesOf(VAULT), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(VAULT),
    });
    const lines = report.entries.filter((e) => e.path === "src.md").map((e) => e.sourceLine);
    // Links are on physical lines 3, 4, 5, 6, 7 and 13 (frontmatter above line 11
    // must not shift the offset-derived line number).
    expect(lines).toEqual(expect.arrayContaining([3, 4, 5, 6, 7, 13]));
  });

  it("keeps one record per source location even if two parse paths add it twice", async () => {
    const content = "[[Existing]]\n";
    const meta = parseNote("dup.md", content);
    // Same offsets added a second time through a second parse path — must dedupe.
    const dup = { ...meta, links: [...meta.links, ...meta.links] };
    const report = buildReferenceReport(
      [{ path: "dup.md", content, meta: dup }],
      { resolveByKind: () => "existing.md", files: ["existing.md"] },
    );
    expect(report.entries.filter((e) => e.path === "dup.md")).toHaveLength(1);
  });

  it("txt bodies never emit outgoing references", () => {
    const meta = parseDocument("note.txt", "plain [[Existing]] text\n");
    expect(meta.links).toEqual([]);
  });

  it("negative: empty file, malformed syntax and unknown extension do not throw", () => {
    const notes: ReferenceReportNote[] = [
      { path: "empty.md", content: "", meta: parseDocument("empty.md", "") },
      { path: "junk.md", content: "[[[\n]]unterpared\nbroken](", meta: parseDocument("junk.md", "[[[\n]]unterpared\nbroken](") },
      { path: "binary.bin", content: "binary\x00blob", meta: parseDocument("binary.bin", "binary\x00blob") },
    ];
    expect(() =>
      buildReferenceReport(notes, { resolveByKind: () => null, files: [] }),
    ).not.toThrow();
  });
});

describe("A5 anchor existence end to end", () => {
  const FILES: Record<string, string> = {
    "target.adoc": [
      "= Target",
      "",
      "[[sec-anchor]]",
      "",
      "ifdef::missing-attr[]",
      "== Conditional section",
      "endif::[]",
    ].join("\n"),
    "source.adoc": [
      "= Source",
      "xref:target.adoc#sec-anchor[Present]",
      "xref:target.adoc#gone[Missing]",
      "xref:existing.md#Existing[MdHeading]",
    ].join("\n"),
    "existing.md": "# Existing\n",
  };

  it("resolves a present anchor; keeps an incomplete target unresolved", async () => {
    const { metadata } = await makeVault(FILES);
    const report = buildReferenceReport(notesOf(FILES), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(FILES),
    });
    const present = report.entries.find((e) => e.target === "target.adoc#sec-anchor");
    expect(present?.status).toBe("resolved");

    const missing = report.entries.find((e) => e.target === "target.adoc#gone");
    // The target holds an unknown ifdef condition -> model incomplete; the gate
    // must not confirm this anchor missing.
    expect(missing?.status).toBe("unresolved");
    expect(missing?.reason).toBe("incomplete-target");

    const mdHeading = report.entries.find((e) => e.target === "existing.md#Existing");
    expect(mdHeading?.status).toBe("resolved");
  });

  it("groups entries by reason", async () => {
    const { metadata } = await makeVault(FILES);
    const report = buildReferenceReport(notesOf(FILES), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(FILES),
    });
    expect(report.byReason["incomplete-target"]).toBeGreaterThan(0);
    expect(report.byReason["anchor-missing"]).toBe(0);
  });
});

describe("anchor-level validation", () => {
  const anchorVault: Record<string, string> = {
    "target.md": "# Welcome\n\n## Second Section\n",
    "target.adoc": [
      "= Adoc Doc",
      "",
      "[[bookmark]]",
      "== Marked Section",
      "",
      "[#other-id]",
      "paragraph",
    ].join("\n"),
    "src.md": [
      "[[target.md#Welcome]]",
      "[[target.md#Second Section]]",
      "[[target.md#No Heading]]",
      "[Welcome](target.md#Welcome)",
      "[Ghost](target.md#Ghost)",
    ].join("\n"),
    "src.adoc": [
      "= Src",
      "xref:target.adoc#bookmark[B]",
      "xref:target.adoc#other-id[O]",
      "xref:target.adoc#Marked%20Section[S]",
      "xref:target.adoc#ghost[G]",
      "xref:target.adoc#{section}[P]",
    ].join("\n"),
  };

  it("matches md heading anchors and flags a missing heading separately", async () => {
    const { metadata } = await makeVault(anchorVault);
    const report = buildReferenceReport(notesOf(anchorVault), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(anchorVault),
    });
    const md = report.entries.filter((e) => e.path === "src.md");
    const bySubpath = (sp: string) => md.find((e) => e.subpath === sp)?.status;
    const byTarget = (t: string) => md.find((e) => e.target === t)?.status;
    expect(bySubpath("Welcome")).toBe("resolved");
    expect(bySubpath("Second Section")).toBe("resolved");
    // A5 gate: a heading-only Tier 1 model is approximate (exact:false), so a
    // missing heading is `unresolved` / `incomplete-target`, not a confirmed
    // `anchor-missing` verdict (#433 removed the weaker second opinion).
    expect(bySubpath("No Heading")).toBe("unresolved");
    expect(byTarget("target.md#Welcome")).toBe("resolved");
    // An `#anchor` in the raw markdown href goes through the A5 completeness
    // gate; a heading-only Tier 1 model cannot confirm absence.
    expect(byTarget("target.md#Ghost")).toBe("unresolved");
  });

  it("matches adoc [[id]] and [#id] anchors plus heading titles", async () => {
    const { metadata } = await makeVault(anchorVault);
    const report = buildReferenceReport(notesOf(anchorVault), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(anchorVault),
    });
    const adoc = report.entries.filter((e) => e.path === "src.adoc");
    const byAnchor = (anchor: string) =>
      adoc.find((e) => e.target.endsWith(`#${anchor}`))?.status;
    expect(byAnchor("bookmark")).toBe("resolved");
    expect(byAnchor("other-id")).toBe("resolved");
    expect(byAnchor("Marked%20Section")).toBe("resolved");
    // A5 gate: explicit Tier 1 ids are approximate, so absence on an otherwise
    // complete target stays `unresolved` rather than confirmed `anchor-missing`.
    expect(byAnchor("ghost")).toBe("unresolved");
  });

  it("keeps an unresolved placeholder anchor as unresolved, never broken", async () => {
    const { metadata } = await makeVault(anchorVault);
    const report = buildReferenceReport(notesOf(anchorVault), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(anchorVault),
    });
    const placeholder = report.entries.find((e) => e.target.includes("{section}"));
    expect(placeholder?.status).toBe("unresolved");
    expect(placeholder?.reason).toBe("attribute");
  });

  it("does not count an anchor-missing reference as a broken graph edge", async () => {
    const files = {
      "a.md": "[[B#Ghost]]\n",
      "b.md": "# B\n",
    };
    const { metadata } = await makeVault(files);
    const graph = metadata.getGraph();
    const edge = graph.edges.find((e) => e.source === "a.md" && e.target === "b.md");
    expect(edge).toBeDefined();
    expect(edge?.kind).toBeUndefined();
  });
});

describe("#433 A5 verdict must not be overwritten by a weaker anchor check", () => {
  const files: Record<string, string> = {
    "target.adoc": [
      "= Target",
      "",
      "[#intro, role=lead]",
      "A lede paragraph.",
      "",
      "anchor:foo[] inline marker",
    ].join("\n"),
    "target.rst": "Title\n=====\n\n.. _rst-id:\n\nBody\n",
    "target.djot": "{#djot-id}\nBody\n",
    "src.adoc": [
      "= Source",
      "xref:target.adoc#intro[Lede]",
      "xref:target.adoc#foo[Inline]",
      "xref:target.rst#rst-id[Rst]",
      "xref:target.djot#djot-id[Djot]",
      "xref:target.rst#gone[MissingRst]",
    ].join("\n"),
    "src.md": [
      "[[target.adoc#intro]]",
      "[[target.adoc#foo]]",
    ].join("\n"),
  };

  it("resolves explicit block ids with attributes and anchor: macros without false anchor-missing", async () => {
    const { metadata } = await makeVault(files);
    const report = buildReferenceReport(notesOf(files), {
      resolveByKind: (link, p) => metadata.resolveByKind(link, p),
      files: Object.keys(files),
    });
    const byAnchor = (anchor: string) =>
      report.entries.find((e) => e.path === "src.adoc" && e.target.endsWith(`#${anchor}`));
    for (const anchor of ["intro", "foo", "rst-id", "djot-id"]) {
      expect(byAnchor(anchor)?.status, `anchor ${anchor}`).toBe("resolved");
      expect(byAnchor(anchor)?.reason, `anchor ${anchor}`).toBe("missing");
    }
    // Exact RST anchors still allow the A5 gate to confirm a genuinely absent id.
    expect(byAnchor("gone")?.status).toBe("anchor-missing");
    expect(byAnchor("gone")?.reason).toBe("anchor");

    const md = report.entries.filter((e) => e.path === "src.md");
    expect(md.map((e) => [e.subpath, e.status])).toEqual([
      ["intro", "resolved"],
      ["foo", "resolved"],
    ]);
  });
});

describe("T-070 graph edges — kind only on broken edges", () => {
  it("tags edges to ghost targets broken and leaves resolved edges plain", async () => {
    const files = {
      "a.md": "[[B]] [[Missing]]\n",
      "b.md": "# B\n",
    };
    const { metadata } = await makeVault(files);
    const graph = metadata.getGraph();
    const aToB = graph.edges.find((e) => e.source === "a.md" && e.target === "b.md");
    const ghost = graph.edges.find((e) => e.target.startsWith("unresolved:"));
    expect(aToB?.kind).toBeUndefined();
    expect(ghost?.kind).toBe("broken");
  });
});

describe("T-070 runner — attachments stay resolvable", () => {
  it("resolves an adoc link to an existing attachment", async () => {
    const { vault, metadata } = await makeVault({
      "docs/guide.adoc": "= Guide\n\nlink:manual.pdf[Manual]\n",
      "manual.pdf": "%PDF-1.4",
    });
    const workspace = { referenceReport: new Store<ReferenceReport | null>(null) };
    const report = await runReferenceCheck({ vault, metadata, workspace });
    const entry = report.entries.find(
      (e) => e.path === "docs/guide.adoc" && e.target === "manual.pdf",
    );
    expect(entry?.status).toBe("resolved");
  });

  it("joins the in-flight scan instead of starting a second one", async () => {
    const { vault, metadata } = await makeVault({
      "docs/guide.adoc": "= Guide\n\nlink:manual.pdf[Manual]\n",
      "manual.pdf": "%PDF-1.4",
    });
    const originalRead = (vault as unknown as { read: (p: string) => Promise<string> }).read;
    let reads = 0;
    (vault as unknown as { read: (p: string) => Promise<string> }).read = async (p: string) => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return originalRead(p);
    };
    const workspace = { referenceReport: new Store<ReferenceReport | null>(null) };
    const first = runReferenceCheck({ vault, metadata, workspace });
    const second = runReferenceCheck({ vault, metadata, workspace });
    await Promise.all([first, second]);
    expect(reads).toBe(1);
  });

  it("parses the content actually read after a same-length edit", async () => {
    const cachedBody = "= Doc\n\n[[Old]]\n";
    const diskBody = "= Doc\n\n[[New]]\n";
    // The stale-cache bug was masked by an identical character count.
    expect(diskBody.length).toBe(cachedBody.length);
    const { vault, metadata } = await makeVault({
      "doc.md": cachedBody,
      "Old.md": "# Old\n",
      "New.md": "# New\n",
    });
    const originalRead = (vault as unknown as { read: (p: string) => Promise<string> }).read;
    (vault as unknown as { read: (p: string) => Promise<string> }).read = async (p: string) =>
      p === "doc.md" ? diskBody : originalRead(p);

    const workspace = { referenceReport: new Store<ReferenceReport | null>(null) };
    const report = await runReferenceCheck({ vault, metadata, workspace });
    const targets = report.entries.filter((e) => e.path === "doc.md").map((e) => e.target);
    expect(targets).toContain("New");
    expect(targets).not.toContain("Old");
  });
});
