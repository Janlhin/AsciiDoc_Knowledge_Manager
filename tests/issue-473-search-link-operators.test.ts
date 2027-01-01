/**
 * Issue #473 — link-aware search operators `xref:` / `backlink:` / `orphan:`.
 *
 * Semantics pinned here:
 * - `xref:<pattern>`: the candidate note has an AsciiDoc cross-reference
 *   (syntax `xref` / `xref-short`) whose target / decoded target / alias /
 *   resolved path matches the pattern. The hit carries the reference context
 *   sentence and the xref's span so the panel can jump straight to that line.
 * - `backlink:<pattern>`: the candidate note has an incoming link (a backlink)
 *   whose source path matches the pattern. The hit carries the context from
 *   the linking note and the link span in that source file (jump target).
 * - `orphan:[tag/<tag>]`: the candidate note has no incoming links; the
 *   optional operand filters by tag (`tag/` prefix accepted).
 * - The Rust FTS index cannot evaluate these: `indexSupportsQuery` tells the
 *   search panel to fall back to substring mode.
 */
import { describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { MetadataIndex } from "@core/metadata";
import {
  evaluateSearch,
  indexSupportsQuery,
  linkFieldsFor,
  parseSearchQuery,
  usesLinkOperators,
} from "@core/search";
import type {
  SearchBacklink,
  SearchInput,
  SearchOutLink,
} from "@core/search";

function baseInput(over: Partial<SearchInput> = {}): SearchInput {
  return {
    path: "notes/source.adoc",
    fileName: "source.adoc",
    basename: "source",
    content: "",
    tags: [],
    ...over,
  };
}

function xrefLink(over: Partial<SearchOutLink> = {}): SearchOutLink {
  return {
    target: "10 Standard/rule.adoc",
    resolvedPath: "10 Standard/rule.adoc",
    syntax: "xref",
    from: 10,
    to: 40,
    context: "See xref:10 Standard/rule.adoc[Rule].",
    ...over,
  };
}

function backlink(over: Partial<SearchBacklink> = {}): SearchBacklink {
  return {
    sourcePath: "foo.adoc",
    sourceBasename: "foo.adoc",
    from: 5,
    to: 30,
    context: "see xref:notes/cited.adoc[]",
    ...over,
  };
}

function run(query: string, input: SearchInput) {
  const parsed = parseSearchQuery(query);
  expect(parsed.error, query).toBeNull();
  expect(parsed.expr, query).not.toBeNull();
  return evaluateSearch(parsed.expr!, input);
}

function matches(query: string, input: SearchInput): boolean {
  return run(query, input).matched;
}

describe("#473 parser: link-aware operators", () => {
  it("xref: takes a single-token operand; following words stay normal terms", () => {
    const parsed = parseSearchQuery("xref:10 Standard");
    expect(parsed.error).toBeNull();
    expect(parsed.expr).toEqual({
      type: "and",
      children: [
        { type: "xref", matcher: { kind: "text", text: "10", caseMode: "default" } },
        {
          type: "term",
          field: "default",
          matcher: { kind: "text", text: "Standard", caseMode: "default" },
        },
      ],
    });
  });

  it("accepts quoted phrases and regex operands", () => {
    expect(parseSearchQuery('xref:"10 Standard"').expr).toEqual({
      type: "xref",
      matcher: { kind: "text", text: "10 Standard", caseMode: "default" },
    });
    expect(parseSearchQuery('backlink:"foo.adoc"').expr).toEqual({
      type: "backlink",
      matcher: { kind: "text", text: "foo.adoc", caseMode: "default" },
    });
    expect(parseSearchQuery("backlink:/foo\\.adoc$/").expr).toEqual({
      type: "backlink",
      matcher: { kind: "regex", source: "foo\\.adoc$", flags: "" },
    });
  });

  it("orphan: without operand = any orphan; the operand is a tag filter", () => {
    expect(parseSearchQuery("orphan:").expr).toEqual({ type: "orphan", tag: null });
    expect(parseSearchQuery("orphan:tag/xxx").expr).toEqual({
      type: "orphan",
      tag: { kind: "text", text: "tag/xxx", caseMode: "default" },
    });
    expect(parseSearchQuery("orphan:xxx").expr).toEqual({
      type: "orphan",
      tag: { kind: "text", text: "xxx", caseMode: "default" },
    });
  });

  it("degrades an empty xref:/backlink: operand to a literal word (like field operators)", () => {
    expect(parseSearchQuery("xref:").expr).toEqual({
      type: "term",
      field: "default",
      matcher: { kind: "text", text: "xref:", caseMode: "default" },
    });
    expect(parseSearchQuery("backlink:").expr).toEqual({
      type: "term",
      field: "default",
      matcher: { kind: "text", text: "backlink:", caseMode: "default" },
    });
  });

  it("leaves group operands of existing operators intact", () => {
    const parsed = parseSearchQuery("tag:(a OR b)");
    expect(parsed.error).toBeNull();
    expect(parsed.expr).toEqual({
      type: "or",
      children: [
        { type: "term", field: "tag", matcher: { kind: "text", text: "a", caseMode: "default" } },
        { type: "term", field: "tag", matcher: { kind: "text", text: "b", caseMode: "default" } },
      ],
    });
  });

  it("composes with negation and case operators", () => {
    expect(parseSearchQuery("-orphan:tag/x").expr).toEqual({
      type: "not",
      child: {
        type: "orphan",
        tag: { kind: "text", text: "tag/x", caseMode: "default" },
      },
    });
    expect(parseSearchQuery("ignore-case:xref:FOO").expr).toEqual({
      type: "xref",
      matcher: { kind: "text", text: "FOO", caseMode: "insensitive" },
    });
    expect(parseSearchQuery("match-case:xref:FOO").expr).toEqual({
      type: "xref",
      matcher: { kind: "text", text: "FOO", caseMode: "sensitive" },
    });
  });
});

describe("#473 xref: outgoing AsciiDoc cross-references", () => {
  const source = baseInput({
    path: "notes/citing.adoc",
    outgoingLinks: [
      xrefLink(),
      xrefLink({
        target: "other.adoc#sec",
        resolvedPath: "other.adoc",
        syntax: "xref-short",
        alias: "Other",
        from: 100,
        to: 120,
        context: "See <<other.adoc#sec,Other>>.",
      }),
      xrefLink({
        target: "linked.adoc",
        resolvedPath: "linked.adoc",
        syntax: "link-macro",
        from: 200,
        to: 220,
        context: "link:linked.adoc[x]",
      }),
      xrefLink({
        target: "included.adoc",
        resolvedPath: "included.adoc",
        syntax: "include",
        from: 300,
        to: 320,
        context: "include::included.adoc[]",
      }),
      xrefLink({
        target: "wiki.adoc",
        resolvedPath: "wiki.adoc",
        syntax: undefined,
        from: 400,
        to: 420,
        context: "[[wiki.adoc]]",
      }),
    ],
  });

  it("matches target substring case-insensitively (xref + xref-short)", () => {
    expect(matches("xref:rule.adoc", source)).toBe(true);
    expect(matches('xref:"10 standard"', source)).toBe(true);
    expect(matches("xref:other.adoc", source)).toBe(true);
    expect(matches("xref:nothere", source)).toBe(false);
  });

  it("matches the alias, and the percent-decoded / resolved target", () => {
    expect(matches("xref:Other", source)).toBe(true);
    // raw target is "10%20Standard/rule.adoc"; decoded + resolved is "10 Standard/rule.adoc"
    expect(matches('xref:"10 Standard/"', source)).toBe(true);
    const unresolved = baseInput({
      outgoingLinks: [xrefLink({ resolvedPath: null })],
    });
    expect(matches('xref:"10 standard"', unresolved)).toBe(true);
  });

  it("only matches AsciiDoc xrefs — not link:, include:: or wikilinks", () => {
    expect(matches("xref:linked.adoc", source)).toBe(false);
    expect(matches("xref:included.adoc", source)).toBe(false);
    expect(matches("xref:wiki.adoc", source)).toBe(false);
  });

  it("never matches an adoc note that has no outgoing links at all", () => {
    expect(matches("xref:anything", baseInput())).toBe(false);
    expect(matches("xref:anything", baseInput({ outgoingLinks: [] }))).toBe(false);
  });

  it("reports the reference context sentence and the xref span as the jump target", () => {
    const out = run("xref:rule", source);
    expect(out.matched).toBe(true);
    expect(out.ranges).toEqual([]);
    expect(out.linkMatches).toEqual([
      {
        path: "notes/citing.adoc",
        from: 10,
        to: 40,
        context: "See xref:10 Standard/rule.adoc[Rule].",
      },
    ]);
  });

  it("honours match-case / ignore-case and regex operands", () => {
    expect(matches("match-case:xref:RULE", source)).toBe(false);
    expect(matches("ignore-case:xref:RULE", source)).toBe(true);
    expect(matches("xref:/rule\\.adoc$/", source)).toBe(true);
    expect(matches("xref:/^10 Standard\\/rule\\.adoc$/", source)).toBe(true);
    expect(matches("xref:/^linked\\.adoc$/", source)).toBe(false);
  });

  it("is negatable", () => {
    expect(matches("-xref:rule", source)).toBe(false);
    expect(matches("-xref:nothere", source)).toBe(true);
  });
});

describe("#473 backlink: incoming link sources", () => {
  const cited = baseInput({
    path: "notes/cited.adoc",
    basename: "cited",
    backlinks: [backlink()],
  });

  it("matches a candidate whose incoming link source matches the operand", () => {
    expect(matches('backlink:"foo.adoc"', cited)).toBe(true);
    expect(matches("backlink:foo", cited)).toBe(true);
    expect(matches('backlink:"FOO.ADOC"', cited)).toBe(true);
    expect(matches('backlink:"bar.adoc"', cited)).toBe(false);
  });

  it("matches a nested source path by substring", () => {
    const nested = baseInput({
      backlinks: [backlink({ sourcePath: "folder/sub/foo.adoc", sourceBasename: "foo.adoc" })],
    });
    expect(matches('backlink:"sub/foo.adoc"', nested)).toBe(true);
    expect(matches('backlink:"foo.adoc"', nested)).toBe(true);
  });

  it("reports the citing note, its span and its context as the jump target", () => {
    const out = run('backlink:"foo.adoc"', cited);
    expect(out.matched).toBe(true);
    expect(out.ranges).toEqual([]);
    expect(out.linkMatches).toEqual([
      { path: "foo.adoc", from: 5, to: 30, context: "see xref:notes/cited.adoc[]" },
    ]);
  });

  it("is not satisfied by outgoing links or by missing backlink data", () => {
    const linksToFoo = baseInput({
      path: "notes/other.adoc",
      outgoingLinks: [xrefLink({ target: "foo.adoc", resolvedPath: "foo.adoc" })],
      backlinks: [],
    });
    expect(matches('backlink:"foo.adoc"', linksToFoo)).toBe(false);
    expect(matches('backlink:"foo.adoc"', baseInput())).toBe(false);
  });

  it("supports regex operands and negation", () => {
    expect(matches("backlink:/^foo\\.adoc$/", cited)).toBe(true);
    expect(matches("backlink:/^bar/", cited)).toBe(false);
    expect(matches('-backlink:"bar.adoc"', cited)).toBe(true);
  });
});

describe("#473 orphan: notes with no incoming links", () => {
  it("matches a note whose backlink set is explicitly empty", () => {
    const out = run("orphan:", baseInput({ backlinks: [] }));
    expect(out.matched).toBe(true);
    expect(out.linkMatches).toEqual([]);
    expect(out.ranges).toEqual([]);
  });

  it("does not match a note with incoming links", () => {
    expect(matches("orphan:", baseInput({ backlinks: [backlink()] }))).toBe(false);
  });

  it("does not treat missing backlink data as orphan (unknown != orphan)", () => {
    expect(matches("orphan:", baseInput())).toBe(false);
  });

  it("filters by tag: orphan:tag/xxx matches the hierarchical tag tag/xxx (and its xxx part)", () => {
    const hier = baseInput({ tags: ["tag/xxx"], backlinks: [] });
    expect(matches("orphan:tag/xxx", hier)).toBe(true);
    expect(matches("orphan:tag/yyy", hier)).toBe(false);
    const hierSub = baseInput({ tags: ["tag/xxx/sub"], backlinks: [] });
    expect(matches("orphan:tag/xxx", hierSub)).toBe(true);
    expect(matches("orphan:tag/xxx/sub", hierSub)).toBe(true);
    // filter-marker reading: orphan:tag/xxx also selects notes tagged xxx
    expect(matches("orphan:tag/xxx", baseInput({ tags: ["xxx"], backlinks: [] }))).toBe(true);
  });

  it("filters by tag for orphan:tag/<tag> and orphan:<tag> (boundary prefix, case-insensitive)", () => {
    const orphan = baseInput({ tags: ["Standard/Grinding"], backlinks: [] });
    expect(matches("orphan:tag/Standard", orphan)).toBe(true);
    expect(matches("orphan:tag/standard/grinding", orphan)).toBe(true);
    expect(matches("orphan:standard", orphan)).toBe(true);
    expect(matches("orphan:tag/standard", orphan)).toBe(true);
    expect(matches("orphan:tag/gri", orphan)).toBe(false);
    expect(matches("orphan:tag/other", orphan)).toBe(false);
  });

  it("requires both orphanhood and the tag when an operand is given", () => {
    const linkedTagged = baseInput({ tags: ["standard"], backlinks: [backlink()] });
    expect(matches("orphan:tag/standard", linkedTagged)).toBe(false);
    const orphanOtherTag = baseInput({ tags: ["other"], backlinks: [] });
    expect(matches("orphan:tag/standard", orphanOtherTag)).toBe(false);
  });

  it("composes with xref: in the same query", () => {
    const orphanWithXref = baseInput({
      path: "notes/standard.adoc",
      tags: ["standard"],
      backlinks: [],
      outgoingLinks: [xrefLink({ target: "foo.adoc", resolvedPath: "foo.adoc" })],
    });
    expect(matches("orphan:tag/standard xref:foo.adoc", orphanWithXref)).toBe(true);
    expect(matches('-orphan: xref:foo.adoc', orphanWithXref)).toBe(false);
  });
});

describe("#473 index mode fallback detection", () => {
  it("usesLinkOperators flags queries that need the substring engine", () => {
    for (const q of [
      "xref:10 Standard",
      'backlink:"foo.adoc"',
      "orphan:tag/xxx",
      "orphan:",
      "foo -backlink:bar.adoc",
      "(xref:a OR b)",
    ]) {
      const parsed = parseSearchQuery(q);
      expect(parsed.error, q).toBeNull();
      expect(usesLinkOperators(parsed.expr), q).toBe(true);
      expect(indexSupportsQuery(q), q).toBe(false);
    }
  });

  it("leaves ordinary queries (and degraded literal words) on the index path", () => {
    for (const q of ["foo", "tag:spec OR baz", "xref:", "backlink:", ""]) {
      const parsed = parseSearchQuery(q);
      expect(usesLinkOperators(parsed.expr), q).toBe(false);
      expect(indexSupportsQuery(q), q).toBe(true);
    }
    // parse errors keep the legacy index behavior
    expect(usesLinkOperators(parseSearchQuery("/(a+)+/").expr)).toBe(false);
    expect(indexSupportsQuery("/(a+)+/")).toBe(true);
  });
});

/* ---------- SearchInput link fields come from metadata ---------- */

const SEED: Record<string, string> = {
  "10 Standard/Rule.adoc": "= Rule\n\nBody.\n",
  "notes/citing.adoc":
    "= Citing\n\nSee xref:10%20Standard/Rule.adoc[Rule] and xref:10%20Standard/Rule.adoc#sec[Sec].\n",
  "notes/reader.md": "# Reader\n\nSee [[Rule]].\n",
  "notes/tagged.adoc": ":tags: tag/xxx\n\n= Tagged\n\nBody.\n",
  "notes/tagger.adoc": "= Tagger\n\nxref:notes/tagged.adoc[Tagged]\n",
  "notes/isolated.adoc": "= Isolated\n\nNo refs here.\n",
  "notes/self.adoc": "= Self\n\nxref:notes/self.adoc[]\n",
};

async function setupVault(seed: Record<string, string> = SEED) {
  const events = new EventBus();
  const vault = new Vault(new MemoryVaultAdapter(seed), events);
  await vault.refreshTree();
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  return { vault, metadata };
}

describe("#473 metadata backlink map + SearchInput link fields", () => {
  it("builds the reverse link map once per revision (no per-file vault scan)", async () => {
    const { metadata } = await setupVault();
    const map = metadata.getBacklinkMap();
    // one entry per link occurrence (citing.adoc xrefs Rule twice)
    expect(map.get("10 Standard/Rule.adoc")?.map((e) => e.sourcePath)).toEqual([
      "notes/citing.adoc",
      "notes/citing.adoc",
      "notes/reader.md",
    ]);
    expect(map.get("notes/tagged.adoc")?.map((e) => e.sourcePath)).toEqual([
      "notes/tagger.adoc",
    ]);
    // self-links never count as backlinks
    expect(map.get("notes/self.adoc")).toBeUndefined();
    // cached while the revision is unchanged
    expect(metadata.getBacklinkMap()).toBe(map);
  });

  it("keeps getBacklinks behavior (grouped contexts, sorted by source path)", async () => {
    const { metadata } = await setupVault();
    const backlinks = metadata.getBacklinks("10 Standard/Rule.adoc");
    expect(backlinks.map((b) => b.sourcePath)).toEqual([
      "notes/citing.adoc",
      "notes/reader.md",
    ]);
    expect(backlinks[0].contexts).toHaveLength(2);
    expect(backlinks[1].contexts).toHaveLength(1);
    expect(metadata.getBacklinks("notes/self.adoc")).toEqual([]);
    expect(metadata.getBacklinks("notes/isolated.adoc")).toEqual([]);
  });

  it("invalidates the reverse map when the index revision bumps", async () => {
    const { metadata } = await setupVault();
    const before = metadata.getBacklinkMap();
    await metadata.ensureFresh(["notes/tagger.adoc"]);
    const after = metadata.getBacklinkMap();
    expect(after).not.toBe(before);
    expect(after.get("notes/tagged.adoc")?.map((e) => e.sourcePath)).toEqual([
      "notes/tagger.adoc",
    ]);
  });

  it("maps metadata links to SearchInput outgoingLinks/backlinks", async () => {
    const { metadata } = await setupVault();
    const map = metadata.getBacklinkMap();

    const citing = linkFieldsFor(
      metadata,
      "notes/citing.adoc",
      metadata.getMetadata("notes/citing.adoc"),
      map,
    );
    expect(citing.outgoingLinks).toHaveLength(2);
    expect(citing.outgoingLinks[0]).toMatchObject({
      target: "10%20Standard/Rule.adoc",
      syntax: "xref",
      resolvedPath: "10 Standard/Rule.adoc",
    });
    expect(citing.outgoingLinks[0].context).toContain("xref:10%20Standard/Rule.adoc[Rule]");
    expect(citing.backlinks).toEqual([]);

    const rule = linkFieldsFor(
      metadata,
      "10 Standard/Rule.adoc",
      metadata.getMetadata("10 Standard/Rule.adoc"),
      map,
    );
    expect(rule.backlinks.map((b) => b.sourcePath)).toEqual([
      "notes/citing.adoc",
      "notes/citing.adoc",
      "notes/reader.md",
    ]);
    expect(rule.backlinks[0]).toMatchObject({
      sourceBasename: "citing.adoc",
      syntax: "xref",
    });
    expect(rule.backlinks[2]).toMatchObject({ sourceBasename: "reader.md" });

    // end to end: evaluate the operators on the metadata-derived SearchInput
    const orphanInput: SearchInput = {
      path: "notes/isolated.adoc",
      fileName: "isolated.adoc",
      basename: "isolated",
      content: "",
      tags: [],
      ...linkFieldsFor(
        metadata,
        "notes/isolated.adoc",
        metadata.getMetadata("notes/isolated.adoc"),
        map,
      ),
    };
    expect(matches("orphan:", orphanInput)).toBe(true);
    expect(matches('backlink:"tagger.adoc"', orphanInput)).toBe(false);

    const ruleInput: SearchInput = {
      path: "10 Standard/Rule.adoc",
      fileName: "Rule.adoc",
      basename: "Rule",
      content: "",
      tags: [],
      ...rule,
    };
    expect(matches('backlink:"foo"', ruleInput)).toBe(false);
    expect(matches('backlink:"citing.adoc"', ruleInput)).toBe(true);

    const citingInput: SearchInput = {
      path: "notes/citing.adoc",
      fileName: "citing.adoc",
      basename: "citing",
      content: "",
      tags: [],
      ...citing,
    };
    expect(matches('xref:"10 standard/rule.adoc"', citingInput)).toBe(true);
    // citing.adoc has no incoming links → orphan; Rule.adoc has backlinks → not
    expect(matches("orphan:", citingInput)).toBe(true);
    expect(matches("orphan:", ruleInput)).toBe(false);
  });
});
