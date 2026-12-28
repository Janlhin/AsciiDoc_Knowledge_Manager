/**
 * Renaming a tag in an AsciiDoc note. Tags live in the `:tags:` line there;
 * `#text#` in the body is highlighting and must never change.
 */
import { describe, expect, it } from "vitest";
import type { DocumentManager } from "@core/documents";
import { EventBus } from "@core/events";
import { MetadataIndex } from "@core/metadata";
import { parseAsciiDoc } from "@core/parsers/asciidoc";
import { renameTagAcrossVault } from "@core/tagRewrite";
import type { Vault } from "@core/vault";

async function rename(content: string, from: string, to: string) {
  const files = new Map([["a.adoc", content]]);
  const read = async (path: string) => files.get(path) ?? "";
  const list = () => [
    { kind: "file", path: "a.adoc", name: "a.adoc", basename: "a", extension: "adoc", size: 1, mtime: 1 },
  ];
  const vault = {
    getFiles: list,
    getIndexableFiles: list,
    read,
    readFresh: read,
    modify: async (path: string, text: string) => {
      files.set(path, text);
    },
  } as unknown as Vault;
  const metadata = new MetadataIndex(vault, new EventBus());
  await metadata.rebuildAll();
  const documents = {
    flushAll: async () => {},
    getOpenPaths: () => [],
    get: () => null,
  } as unknown as DocumentManager;
  const result = await renameTagAcrossVault({ vault, metadata, documents }, from, to);
  return { result, text: files.get("a.adoc") };
}

describe("tag rename in AsciiDoc", () => {
  it("changes the :tags: line and leaves highlighted text alone", async () => {
    const body = "\n#project text# and #project\nxref:n.adoc#project[x]\n\n----\n:tags: project\n----\n";
    const { result, text } = await rename(
      `= Note\n:tags: project,  projects , project/a, keep\n:keywords: project\n${body}`,
      "project",
      "work",
    );
    expect(result).toEqual({ filesChanged: 1, tagsRewritten: 2, skipped: [] });
    expect(text).toBe(`= Note\n:tags: work,  projects , work/a, keep\n:keywords: project\n${body}`);
  });

  it("finds the tag even when its name also occurs in the word tags", async () => {
    expect((await rename("= N\n:tags: a, tags\n", "a", "b")).text).toBe("= N\n:tags: b, tags\n");
    expect((await rename("= N\n:tags: a, tags\n", "tags", "t")).text).toBe("= N\n:tags: a, t\n");
  });

  it("points each tag at its own text", () => {
    const text = "= N\n:tags: a,, tags\n";
    const { tags } = parseAsciiDoc("a.adoc", text);
    expect(tags.map((t) => text.slice(t.from, t.from + t.tag.length))).toEqual(["a", "tags"]);
  });
});
