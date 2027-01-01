// @vitest-environment jsdom
/**
 * Issue #385: unlinked mentions in AsciiDoc sources must recognize adoc
 * syntax, exclude attribute lines / code / existing xrefs, and convert matches
 * into `xref:path.adoc[原文]` (or `xref-short` / `link-macro`) using the
 * `adocInsertLinkSyntax` + `linkPathFormat` settings, with the frozen R16/R24
 * write discipline (flushAll + readFresh + re-derive + post-rewrite verify).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { MetadataIndex, parseDocument } from "@core/metadata";
import { Vault } from "@core/vault";
import type { DocumentManager } from "@core/documents";
import {
  adocInsertLinkSyntax,
  formatAdocLink,
  setAdocInsertLinkSyntax,
  setLinkPathFormat,
  setLinkUseMarkdown,
} from "@core/linkFormat";
import {
  deriveMentionTerms,
  findUnlinkedMentions,
  linkAllMentionsInFile,
  linkOneMention,
  type MentionLinkDeps,
} from "@core/unlinkedMentions";
import { isIndexable } from "@core/parsers/indexable";

interface FakeVault {
  files: Map<string, string>;
  folders: Set<string>;
  getFiles: () => Array<{ kind: "file"; path: string; name: string; basename: string; extension: string; size: number; mtime: number }>;
  getIndexableFiles: () => ReturnType<FakeVault["getFiles"]>;
  read: (p: string) => Promise<string>;
  readFresh: (p: string) => Promise<string>;
  modify: (p: string, c: string) => Promise<void>;
  fileExists: (p: string) => boolean;
  folderExists: (p: string) => boolean;
}

function nameOf(path: string): { name: string; basename: string; extension: string } {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return {
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : "",
  };
}

function makeVault(seed: Record<string, string>): FakeVault {
  const files = new Map<string, string>(Object.entries(seed));
  const folders = new Set<string>();
  for (const p of files.keys()) {
    let parent = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    while (parent) {
      folders.add(parent);
      parent = parent.includes("/") ? parent.slice(0, parent.lastIndexOf("/")) : "";
    }
  }
  const getFiles = () =>
    [...files.entries()].map(([path, content]) => ({
      kind: "file" as const,
      path,
      ...nameOf(path),
      size: content.length,
      mtime: 1,
    }));
  const readFresh = vi.fn(async (p: string) => files.get(p) ?? "");
  return {
    files,
    folders,
    getFiles,
    getIndexableFiles: () => getFiles().filter((f) => isIndexable(f.path)),
    read: async (p) => files.get(p) ?? "",
    readFresh,
    modify: async (p, c) => {
      files.set(p, c);
    },
    fileExists: (p) => files.has(p),
    folderExists: (p) => folders.has(p),
  };
}

async function makeDeps(seed: Record<string, string>): Promise<{
  deps: MentionLinkDeps;
  vault: FakeVault;
  flushAll: ReturnType<typeof vi.fn>;
}> {
  const events = new EventBus();
  const vault = makeVault(seed);
  const metadata = new MetadataIndex(vault as unknown as Vault, events);
  await metadata.rebuildAll();
  const flushAll = vi.fn(async () => {});
  const documents = {
    flushAll,
    getOpenPaths: () => [],
    get: () => null,
  } as unknown as DocumentManager;
  return { deps: { vault: vault as unknown as Vault, metadata, documents }, vault, flushAll };
}

beforeEach(() => {
  localStorage.clear();
  setAdocInsertLinkSyntax("xref");
  setLinkPathFormat("shortest");
  setLinkUseMarkdown(false);
});

describe("issue #385: adocInsertLinkSyntax setting and formatAdocLink", () => {
  it("defaults to xref and honours linkPathFormat + xref-short / link-macro", async () => {
    expect(adocInsertLinkSyntax.get()).toBe("xref");
    const { deps } = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n",
      "Archive/Other.adoc": "= Other\n",
    });
    const { metadata } = deps;
    expect(formatAdocLink(metadata, "Notes/Welcome.adoc", "Archive/Other.adoc", "Welcome")).toBe(
      "xref:Welcome.adoc[Welcome]",
    );
    setLinkPathFormat("relative");
    expect(formatAdocLink(metadata, "Notes/Welcome.adoc", "Archive/Other.adoc", "Welcome")).toBe(
      "xref:../Notes/Welcome.adoc[Welcome]",
    );
    setLinkPathFormat("absolute");
    expect(formatAdocLink(metadata, "Notes/Welcome.adoc", "Archive/Other.adoc", "Welcome")).toBe(
      "xref:Notes/Welcome.adoc[Welcome]",
    );
    setLinkPathFormat("shortest");
    expect(formatAdocLink(metadata, "Notes/Welcome.adoc", "Archive/Other.adoc", "Welcome")).toBe(
      "xref:Welcome.adoc[Welcome]",
    );
    setAdocInsertLinkSyntax("xref-short");
    expect(formatAdocLink(metadata, "Notes/Welcome.adoc", "Archive/Other.adoc", "Welcome")).toBe(
      "<<Welcome.adoc,Welcome>>",
    );
    setAdocInsertLinkSyntax("link-macro");
    expect(formatAdocLink(metadata, "Notes/Welcome.adoc", "Archive/Other.adoc", "Welcome")).toBe(
      "link:Welcome.adoc[Welcome]",
    );
    setAdocInsertLinkSyntax("bogus" as "xref");
    expect(adocInsertLinkSyntax.get()).toBe("xref");
  });

  it("persists the chosen syntax across reloads", async () => {
    setAdocInsertLinkSyntax("xref-short");
    expect(localStorage.getItem("geode.adocInsertLinkSyntax")).toBe("xref-short");
    vi.resetModules();
    const mod = await import("@core/linkFormat");
    expect(mod.adocInsertLinkSyntax.get()).toBe("xref-short");
  });
});

describe("issue #385: adoc mention detection", () => {
  it("includes adoc :aliases: attributes in deriveMentionTerms", async () => {
    const { deps } = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n:aliases: ZK, Welcome Notes\n",
    });
    expect(deriveMentionTerms(deps.metadata.getMetadata("Notes/Welcome.adoc")!)).toEqual([
      "Welcome",
      "ZK",
      "Welcome Notes",
    ]);
  });

  it("blanks adoc attribute lines, comments, verbatim blocks, inline code and existing links", async () => {
    const content = [
      ":aliases: Welcome",
      ":description: Welcome in attribute",
      ":!Welcome:",
      "",
      "= Other",
      "",
      "See xref:Welcome.adoc[Welcome] and <<Welcome.adoc,Welcome>> and link:Welcome.adoc[Welcome] and include::Welcome.adoc[].",
      "",
      "----",
      "Listing Welcome",
      "----",
      "....",
      "Literal Welcome",
      "....",
      "",
      "// comment Welcome",
      "",
      "`inline Welcome`",
      "",
      "Plain Welcome mention and alias Zettelkasten here.",
    ].join("\n");
    const sourceMeta = parseDocument("Notes/Other.adoc", content);
    const spans = findUnlinkedMentions(content, sourceMeta, ["Welcome", "Zettelkasten"]);
    expect(spans.map((s) => s.text)).toEqual(["Welcome", "Zettelkasten"]);
  });
});

describe("issue #385: adoc conversion write path", () => {
  it("converts mentions into xref:path.adoc[原文] with flushAll + readFresh + post-rewrite verification", async () => {
    const { deps, vault, flushAll } = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n:aliases: ZK\n",
      "Notes/Other.adoc": "= Other\n\nSee Welcome and ZK.\n",
    });
    const res = await linkAllMentionsInFile(deps, "Notes/Welcome.adoc", "Notes/Other.adoc");
    expect(res.skipped).toEqual([]);
    expect(res.filesChanged).toBe(1);
    expect(res.mentionsLinked).toBe(2);
    expect(vault.files.get("Notes/Other.adoc")).toBe(
      "= Other\n\nSee xref:Welcome.adoc[Welcome] and xref:Welcome.adoc[ZK].\n",
    );
    expect(flushAll).toHaveBeenCalledTimes(1);
    expect(vault.readFresh).toHaveBeenCalledWith("Notes/Other.adoc");

    // idempotent: existing xrefs are never reported / re-linked
    const again = await linkAllMentionsInFile(deps, "Notes/Welcome.adoc", "Notes/Other.adoc");
    expect(again.skipped).toEqual([]);
    expect(again.filesChanged).toBe(0);
    expect(vault.files.get("Notes/Other.adoc")).toBe(
      "= Other\n\nSee xref:Welcome.adoc[Welcome] and xref:Welcome.adoc[ZK].\n",
    );
  });

  it("uses relative / absolute paths per linkPathFormat", async () => {
    setLinkPathFormat("relative");
    const rel = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n",
      "Archive/Other.adoc": "= Other\n\nSee Welcome.\n",
    });
    const r1 = await linkAllMentionsInFile(rel.deps, "Notes/Welcome.adoc", "Archive/Other.adoc");
    expect(r1.skipped).toEqual([]);
    expect(rel.vault.files.get("Archive/Other.adoc")).toBe(
      "= Other\n\nSee xref:../Notes/Welcome.adoc[Welcome].\n",
    );

    setLinkPathFormat("absolute");
    const abs = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n",
      "Archive/Other.adoc": "= Other\n\nSee Welcome.\n",
    });
    const r2 = await linkAllMentionsInFile(abs.deps, "Notes/Welcome.adoc", "Archive/Other.adoc");
    expect(r2.skipped).toEqual([]);
    expect(abs.vault.files.get("Archive/Other.adoc")).toBe(
      "= Other\n\nSee xref:Notes/Welcome.adoc[Welcome].\n",
    );
  });

  it("writes xref-short and link-macro forms when selected", async () => {
    for (const [syntax, expected] of [
      ["xref-short", "= Other\n\nSee <<Welcome.adoc,Welcome>>.\n"],
      ["link-macro", "= Other\n\nSee link:Welcome.adoc[Welcome].\n"],
    ] as const) {
      setAdocInsertLinkSyntax(syntax);
      const { deps, vault } = await makeDeps({
        "Notes/Welcome.adoc": "= Welcome\n",
        "Notes/Other.adoc": "= Other\n\nSee Welcome.\n",
      });
      const res = await linkOneMention(deps, "Notes/Welcome.adoc", "Notes/Other.adoc", {
        from: 12,
        to: 19,
        text: "Welcome",
      });
      expect(res.skipped, syntax).toEqual([]);
      expect(res.mentionsLinked, syntax).toBe(1);
      expect(vault.files.get("Notes/Other.adoc"), syntax).toBe(expected);
    }
  });

  it("skips rather than blind-writing when the generated link cannot resolve back", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/Bad]Name.adoc": "= Bad]Name\n",
      "Notes/Other.adoc": "= Other\n\nSee Bad]Name here.\n",
    });
    const res = await linkAllMentionsInFile(deps, "Notes/Bad]Name.adoc", "Notes/Other.adoc");
    expect(res.filesChanged).toBe(0);
    expect(res.skipped.length).toBe(1);
    expect(vault.files.get("Notes/Other.adoc")).toBe("= Other\n\nSee Bad]Name here.\n");
  });

  it("keeps the .md wikilink path untouched", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/Welcome.md": "---\naliases: [Greeting]\n---\n# Welcome\n",
      "Notes/Other.md": "---\ntitle: Welcome\n---\n\nSee Greeting and [[Welcome]] and `Welcome`.\n",
    });
    const res = await linkAllMentionsInFile(deps, "Notes/Welcome.md", "Notes/Other.md");
    expect(res.skipped).toEqual([]);
    expect(res.mentionsLinked).toBe(1);
    expect(vault.files.get("Notes/Other.md")).toBe(
      "---\ntitle: Welcome\n---\n\nSee [[Greeting]] and [[Welcome]] and `Welcome`.\n",
    );
  });
});
