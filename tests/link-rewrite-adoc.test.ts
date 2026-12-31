// @vitest-environment jsdom
/**
 * A2: `.adoc` rename / merge rewrites `xref:`, short xref (`<<...>>`),
 * `link:` and `include::` references. Pins the R16 engine's data-safety rules:
 *
 *  - the four adoc macros are captured as document targets (not attachments);
 *  - only the path segment is replaced — anchor, display text and include
 *    options stay byte-for-byte;
 *  - a folder rename rewrites path-form references by prefix;
 *  - Antora resource ids (`component:module:page`, `partial$x`) are skipped,
 *    never rewritten;
 *  - Markdown wikilink / markdown-href behaviour stays unchanged.
 *
 * The vault is an in-memory map behind a thin stub; the real MetadataIndex
 * does the parsing/resolution. No Tauri I/O.
 */
import { describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { Vault } from "@core/vault";
import { MetadataIndex } from "@core/metadata";
import type { DocumentManager } from "@core/documents";
import {
  renameWithLinkUpdate,
  rewriteLinksForMerge,
  type LinkRewriteDeps,
} from "@core/linkRewrite";
import { isIndexable } from "@core/parsers/indexable";

interface FakeVault {
  files: Map<string, string>;
  folders: Set<string>;
  writeCount: number;
  getFiles: () => Array<{ kind: "file"; path: string; name: string; basename: string; extension: string; size: number; mtime: number }>;
  getIndexableFiles: () => ReturnType<FakeVault["getFiles"]>;
  read: (p: string) => Promise<string>;
  readFresh: (p: string) => Promise<string>;
  modify: (p: string, c: string) => Promise<void>;
  fileExists: (p: string) => boolean;
  folderExists: (p: string) => boolean;
  rename: (oldP: string, newP: string) => Promise<void>;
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

function makeVault(seed: Record<string, string>, events: EventBus): FakeVault {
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
  let writeCount = 0;
  const emitRename = (oldP: string, newP: string) => {
    events.emit("file:renamed", { oldPath: oldP, newPath: newP });
    events.emit("vault:changed", { reason: "rename" });
  };
  return {
    files,
    folders,
    get writeCount() {
      return writeCount;
    },
    getFiles,
    getIndexableFiles: () => getFiles().filter((f) => isIndexable(f.path)),
    read: async (p) => files.get(p) ?? "",
    readFresh: async (p) => files.get(p) ?? "",
    modify: async (p, c) => {
      writeCount++;
      files.set(p, c);
    },
    fileExists: (p) => files.has(p),
    folderExists: (p) => folders.has(p),
    async rename(oldP, newP) {
      if (files.has(oldP)) {
        files.set(newP, files.get(oldP)!);
        files.delete(oldP);
        emitRename(oldP, newP);
        return;
      }
      // folder rename: move every prefixed entry
      const prefix = oldP + "/";
      for (const [p, c] of [...files]) {
        if (p.startsWith(prefix)) {
          files.delete(p);
          files.set(newP + p.slice(oldP.length), c);
        }
      }
      folders.delete(oldP);
      folders.add(newP);
      emitRename(oldP, newP);
    },
  };
}

async function makeDeps(seed: Record<string, string>): Promise<{ deps: LinkRewriteDeps; vault: FakeVault; metadata: MetadataIndex }> {
  const events = new EventBus();
  const vault = makeVault(seed, events);
  const metadata = new MetadataIndex(vault as unknown as Vault, events);
  await metadata.rebuildAll();
  const documents = {
    flushAll: async () => {},
    getOpenPaths: () => [],
    get: () => null,
  } as unknown as DocumentManager;
  return { deps: { vault: vault as unknown as Vault, metadata, documents }, vault, metadata };
}

describe("A2 adoc rename rewrite", () => {
  it("rewrites xref / short xref / link / include targets after a file rename", async () => {
    const { deps, vault } = await makeDeps({
      "a.adoc": "= A\n",
      "guide.adoc": [
        "= Guide",
        "",
        "xref:a.adoc[See]",
        "<<a.adoc,Text>>",
        "link:a.adoc[Go]",
        "include::a.adoc[]",
      ].join("\n"),
    });

    const result = await renameWithLinkUpdate(deps, "a.adoc", "b.adoc");

    expect(result.skipped).toEqual([]);
    expect(result.linksRewritten).toBe(4);
    expect(result.includesRewritten).toBe(1);
    const body = vault.files.get("guide.adoc")!;
    expect(body).toContain("xref:b.adoc[See]");
    expect(body).toContain("<<b.adoc,Text>>");
    expect(body).toContain("link:b.adoc[Go]");
    expect(body).toContain("include::b.adoc[]");
    expect(body).not.toContain("a.adoc");
  });

  it("preserves anchor, display title and include option tails verbatim", async () => {
    const { deps, vault } = await makeDeps({
      "a.adoc": "= A\n",
      "guide.adoc": [
        "xref:a.adoc#sec[Title]",
        "<<a.adoc#deep,Aliased>>",
        "include::a.adoc[tag=x,lines=1..3]",
      ].join("\n"),
    });

    const result = await renameWithLinkUpdate(deps, "a.adoc", "b.adoc");

    expect(result.skipped).toEqual([]);
    const body = vault.files.get("guide.adoc")!;
    expect(body).toContain("xref:b.adoc#sec[Title]");
    expect(body).toContain("<<b.adoc#deep,Aliased>>");
    expect(body).toContain("include::b.adoc[tag=x,lines=1..3]");
  });

  it("rewrites path-form references when the parent folder is renamed", async () => {
    const { deps, vault } = await makeDeps({
      "old/a.adoc": "= A\n",
      "guide.adoc": "xref:old/a.adoc[]\n",
    });

    const result = await renameWithLinkUpdate(deps, "old", "new");

    expect(result.skipped).toEqual([]);
    expect(vault.files.has("new/a.adoc")).toBe(true);
    expect(vault.files.get("guide.adoc")).toContain("xref:new/a.adoc[]");
  });

  it("skips Antora resource ids without rewriting their bytes", async () => {
    const source = [
      "xref:component:module:page.adoc[]",
      "xref:partial$intro.adoc[]",
      "link:version@component:page.adoc[X]",
    ].join("\n");
    const { deps, vault } = await makeDeps({
      "guide.adoc": source,
    });

    const result = await renameWithLinkUpdate(deps, "guide.adoc", "guide2.adoc");

    // nothing resolves to a moved file here; Antora ids must not be captured
    expect(result.filesChanged).toBe(0);
    expect(vault.files.get("guide2.adoc")).toBe(source);
  });

  it("merge path rewrites adoc references without moving the file", async () => {
    const { deps, vault } = await makeDeps({
      "from.adoc": "= From\n",
      "into.adoc": "= Into\n\nxref:from.adoc[Old]\n",
    });

    const result = await rewriteLinksForMerge(deps, "from.adoc", "into.adoc");

    expect(result.skipped).toEqual([]);
    expect(result.linksRewritten).toBe(1);
    expect(vault.files.get("into.adoc")).toContain("xref:into.adoc[Old]");
  });

  it("markdown rename behaviour is unchanged", async () => {
    const { deps, vault } = await makeDeps({
      "welcome.md": "# Welcome\n",
      "note.md": "[[Welcome]]\n[See](welcome.md)\n",
    });

    const result = await renameWithLinkUpdate(deps, "welcome.md", "home.md");

    expect(result.skipped).toEqual([]);
    const body = vault.files.get("note.md")!;
    expect(body).toContain("[[home]]");
    expect(body).toContain("[See](home.md)");
  });
});

describe("issue #427: isDocPath and .md suffix hardcoding", () => {
  it("rewrites a path-form wikilink to a renamed .rst document and refreshes the index", async () => {
    const { deps, vault, metadata } = await makeDeps({
      "Notes/a.rst": "= A\n",
      "guide.md": "# Guide\n\n[[Notes/a]]\n",
    });

    const result = await renameWithLinkUpdate(deps, "Notes/a.rst", "Docs/b.rst");

    expect(result.skipped).toEqual([]);
    expect(result.filesChanged).toBe(1);
    expect(result.linksRewritten).toBe(1);
    expect(vault.files.get("guide.md")).toContain("[[Docs/b.rst]]");
    expect(vault.files.get("guide.md")).not.toContain("[[Notes/a]]");
    const paths = metadata.getAll().map((m) => m.path);
    expect(paths).toContain("Docs/b.rst");
    expect(paths).not.toContain("Notes/a.rst");
    expect(metadata.resolveLink("Notes/a", "guide.md")).toBeNull();
    expect(metadata.resolveLink("Docs/b.rst", "guide.md")).toBe("Docs/b.rst");
  });

  it("rewrites wikilinks to every indexable format under a renamed folder", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/a.rst": "= A\n",
      "Notes/b.txt": "B\n",
      "Notes/c.djot": "# C\n",
      "Notes/d.adoc": "= D\n",
      "guide.md": "[[Notes/a]]\n[[Notes/b]]\n[[Notes/c]]\n[[Notes/d]]\n",
    });

    const result = await renameWithLinkUpdate(deps, "Notes", "Docs");

    expect(result.skipped).toEqual([]);
    expect(result.linksRewritten).toBe(4);
    const body = vault.files.get("guide.md")!;
    expect(body).toContain("[[Docs/a.rst]]");
    expect(body).toContain("[[Docs/b.txt]]");
    expect(body).toContain("[[Docs/c.djot]]");
    expect(body).toContain("[[Docs/d.adoc]]");
    expect(body).not.toContain("[[Notes/");
  });

  it("rewrites markdown hrefs using the real extension of the renamed document", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/a.rst": "= A\n",
      "guide.md": "[A](Notes/a.rst)\n",
    });

    const result = await renameWithLinkUpdate(deps, "Notes/a.rst", "Docs/b.rst");

    expect(result.skipped).toEqual([]);
    expect(result.linksRewritten).toBe(1);
    expect(vault.files.get("guide.md")).toContain("[A](Docs/b.rst)");
  });

  it("does not rewrite or write an .adoc referrer whose basename link still resolves", async () => {
    const { deps, vault, metadata } = await makeDeps({
      "Folder/Note.adoc": "= Note\n",
      "guide.md": "[[Note]]\n",
    });
    const writesBefore = vault.writeCount;

    const result = await renameWithLinkUpdate(deps, "Folder/Note.adoc", "Other/Note.adoc");

    expect(result.skipped).toEqual([]);
    expect(result.filesChanged).toBe(0);
    expect(result.linksRewritten).toBe(0);
    expect(vault.writeCount).toBe(writesBefore);
    expect(vault.files.get("guide.md")).toBe("[[Note]]\n");
    expect(metadata.resolveLink("Note", "guide.md")).toBe("Other/Note.adoc");
  });

  it("keeps attachments distinct from indexable documents on folder rename", async () => {
    const { deps, vault } = await makeDeps({
      "Notes/a.adoc": "= A\n",
      "Notes/pic.png": "PNG",
      "guide.md": "[[Notes/a]]\n[[Notes/pic.png]]\n",
    });

    const result = await renameWithLinkUpdate(deps, "Notes", "Docs");

    expect(result.skipped).toEqual([]);
    expect(result.linksRewritten).toBe(2);
    const body = vault.files.get("guide.md")!;
    expect(body).toContain("[[Docs/a.adoc]]");
    expect(body).toContain("[[Docs/pic.png]]");
  });
});
