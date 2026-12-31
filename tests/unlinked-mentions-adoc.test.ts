// @vitest-environment jsdom
/**
 * Issue #422: unlinked-mentions must strip every indexable document extension
 * (default `.adoc`, plus `.rst` / `.djot` / `.txt` / `.md`), not just `.md`.
 *
 * Covers both hardcoded sites in `src/core/unlinkedMentions.ts`:
 *  - `deriveMentionTerms` (matching term from the active note's basename)
 *  - link path disambiguation (full vault-root path when the basename is ambiguous)
 * Issue #385 changed the default insertion syntax for `.adoc` sources from
 * `[[..]]` to `xref:path.adoc[..]`, so the link assertions below expect xref.
 */
import { describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { MetadataIndex, parseNote } from "@core/metadata";
import { Vault } from "@core/vault";
import type { DocumentManager } from "@core/documents";
import {
  deriveMentionTerms,
  linkAllMentionsInFile,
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
  return {
    files,
    folders,
    getFiles,
    getIndexableFiles: () => getFiles().filter((f) => isIndexable(f.path)),
    read: async (p) => files.get(p) ?? "",
    readFresh: async (p) => files.get(p) ?? "",
    modify: async (p, c) => {
      files.set(p, c);
    },
    fileExists: (p) => files.has(p),
    folderExists: (p) => folders.has(p),
  };
}

async function makeDeps(seed: Record<string, string>): Promise<{ deps: MentionLinkDeps; vault: FakeVault }> {
  const events = new EventBus();
  const vault = makeVault(seed);
  const metadata = new MetadataIndex(vault as unknown as Vault, events);
  await metadata.rebuildAll();
  const documents = {
    flushAll: async () => {},
    getOpenPaths: () => [],
    get: () => null,
  } as unknown as DocumentManager;
  return { deps: { vault: vault as unknown as Vault, metadata, documents }, vault };
}

describe("issue #422: unlinked mentions across all indexable extensions", () => {
  it("deriveMentionTerms strips the default .adoc suffix (and other doc suffixes) from basename", () => {
    for (const ext of [".adoc", ".ADOC", ".md", ".MD", ".rst", ".djot", ".txt"]) {
      const meta = parseNote(`Notes/Welcome${ext}`, "---\naliases: [Greeting]\n---\n");
      expect(deriveMentionTerms(meta), ext).toEqual(["Welcome", "Greeting"]);
    }
  });

  it("links a plain-text mention of a default .adoc note with xref syntax", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n",
      "Notes/Other.adoc": "= Other\n\nSee Welcome for details.\n",
    });
    const res = await linkAllMentionsInFile(deps, "Notes/Welcome.adoc", "Notes/Other.adoc");
    expect(res.skipped).toEqual([]);
    expect(res.filesChanged).toBe(1);
    expect(res.mentionsLinked).toBe(1);
    expect(vault.files.get("Notes/Other.adoc")).toBe(
      "= Other\n\nSee xref:Welcome.adoc[Welcome] for details.\n",
    );
  });

  it("uses the full path in the disambiguation fallback for .adoc", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/Welcome.adoc": "= Welcome\n",
      "Archive/Welcome.adoc": "= Welcome\n",
      "Archive/Other.adoc": "= Other\n\nSee Welcome for details.\n",
    });
    const res = await linkAllMentionsInFile(deps, "Notes/Welcome.adoc", "Archive/Other.adoc");
    expect(res.skipped).toEqual([]);
    expect(res.filesChanged).toBe(1);
    expect(vault.files.get("Archive/Other.adoc")).toBe(
      "= Other\n\nSee xref:Notes/Welcome.adoc[Welcome] for details.\n",
    );
    expect(deps.metadata.resolveLink("Notes/Welcome", "Archive/Other.adoc")).toBe("Notes/Welcome.adoc");
  });

  it("links plain-text mentions for .rst / .djot / .txt active notes too", async () => {
    for (const ext of [".rst", ".djot", ".txt"]) {
      const { deps, vault } = await makeDeps({
        [`Notes/Welcome${ext}`]: "Welcome\n",
        "Notes/Other.adoc": "= Other\n\nSee Welcome for details.\n",
      });
      const res = await linkAllMentionsInFile(deps, `Notes/Welcome${ext}`, "Notes/Other.adoc");
      expect(res.skipped, ext).toEqual([]);
      expect(vault.files.get("Notes/Other.adoc"), ext).toBe(
        `= Other\n\nSee xref:Welcome${ext}[Welcome] for details.\n`,
      );
    }
  });
});
