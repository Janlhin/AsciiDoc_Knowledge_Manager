// @vitest-environment jsdom
/**
 * AsciiDoc-first link resolution priority and unresolved-link fallback contract.
 *
 * Covers:
 *  - referrer-format-first, then `.adoc` → `.rst` / `.djot` → `.md` → `.txt`;
 *  - explicit suffix authority and no regression for Markdown referrers;
 *  - three-state cross-format reference verdicts (resolved / broken / unresolved);
 *  - `openLinkText` never creating a fallback file for a missing target;
 *  - the format contract document matching the implemented behaviour.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { MetadataIndex, parseDocument } from "@core/metadata";
import {
  RESOLVE_EXTENSIONS,
  formatPreferenceRank,
  isIndexable,
  resolveExtensionOrder,
} from "@core/parsers/indexable";
import { buildReferenceReport, type ReferenceReportNote } from "@core/referenceReport";
import type { Vault as VaultType } from "@core/types";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { Workspace } from "@core/workspace";
import { DocumentManager } from "@core/documents";
import { CommandRegistry } from "@core/commands";
import { PluginManager } from "@core/plugins";
import { createCompatContext } from "@compat/obsidian/context";

function makeIndex(files: Record<string, string>): MetadataIndex {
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
  } as unknown as VaultType;
  return new MetadataIndex(vault, new EventBus());
}

function notesOf(files: Record<string, string>): ReferenceReportNote[] {
  return Object.entries(files).map(([path, content]) => ({
    path,
    content,
    meta: parseDocument(path, content),
  }));
}

describe("extension-less link resolution order", () => {
  it("ranks the referrer format first, then .adoc → .rst/.djot → .md → .txt", () => {
    expect(RESOLVE_EXTENSIONS).toEqual([".adoc", ".rst", ".djot", ".md", ".txt"]);
    expect(resolveExtensionOrder("guide.adoc")).toEqual([".adoc", ".rst", ".djot", ".md", ".txt"]);
    expect(resolveExtensionOrder("guide.md")).toEqual([".md", ".adoc", ".rst", ".djot", ".txt"]);
    expect(resolveExtensionOrder("guide.rst")).toEqual([".rst", ".adoc", ".djot", ".md", ".txt"]);
    expect(resolveExtensionOrder("guide.djot")).toEqual([".djot", ".adoc", ".rst", ".md", ".txt"]);
    expect(resolveExtensionOrder("guide.txt")).toEqual([".txt", ".adoc", ".rst", ".djot", ".md"]);
    expect(resolveExtensionOrder("guide.png")).toEqual([".adoc", ".rst", ".djot", ".md", ".txt"]);
    expect(formatPreferenceRank("Note.md", "src.md")).toBeLessThan(
      formatPreferenceRank("Note.adoc", "src.md"),
    );
    expect(formatPreferenceRank("Note.adoc", "src.adoc")).toBeLessThan(
      formatPreferenceRank("Note.md", "src.adoc"),
    );
  });

  it("prefers the same format as the referring note when names collide", async () => {
    const index = makeIndex({
      "Note.adoc": "= Adoc\n",
      "Note.rst": "Rst\n=\n",
      "Note.djot": "= Djot\n",
      "Note.md": "# Md\n",
      "Note.txt": "plain\n",
      "src.adoc": "= A\n",
      "src.rst": "R\n=\n",
      "src.djot": "= D\n",
      "src.md": "# M\n",
      "src.txt": "plain\n",
    });
    await index.rebuildAll();
    expect(index.resolveLink("Note", "src.adoc")).toBe("Note.adoc");
    expect(index.resolveLink("Note", "src.rst")).toBe("Note.rst");
    expect(index.resolveLink("Note", "src.djot")).toBe("Note.djot");
    expect(index.resolveLink("Note", "src.md")).toBe("Note.md");
    expect(index.resolveLink("Note", "src.txt")).toBe("Note.txt");
  });

  it("prefers .adoc over .md when the referrer has no same-format candidate", async () => {
    const index = makeIndex({
      "Note.adoc": "= Adoc\n",
      "Note.md": "# Md\n",
      "docs/Note.adoc": "= Adoc\n",
      "docs/Note.md": "# Md\n",
      "src.rst": "R\n=\n",
      "src.djot": "= D\n",
      "docs/src.rst": "R\n=\n",
    });
    await index.rebuildAll();
    expect(index.resolveLink("Note", "src.rst")).toBe("Note.adoc");
    expect(index.resolveLink("Note", "src.djot")).toBe("Note.adoc");
    expect(index.resolveLink("Note", "")).toBe("Note.adoc");
    expect(index.resolveLink("docs/Note", "src.rst")).toBe("docs/Note.adoc");
    expect(index.resolveLink("docs/Note", "docs/src.rst")).toBe("docs/Note.adoc");
    expect(index.resolveMarkdownLink("/docs/Note", "src.rst")).toBe("docs/Note.adoc");
    expect(index.resolveMarkdownLink("../docs/Note", "other/src.rst")).toBe("docs/Note.adoc");
  });

  it("keeps .rst / .djot ahead of .md / .txt after .adoc", async () => {
    const index = makeIndex({
      "Note.rst": "Rst\n=\n",
      "Note.djot": "= Djot\n",
      "Note.md": "# Md\n",
      "Note.txt": "plain\n",
      "src.adoc": "= Adoc\n",
      "src.txt": "plain\n",
    });
    await index.rebuildAll();
    // No Note.adoc → .rst comes before .djot, .md and .txt
    expect(index.resolveLink("Note", "src.adoc")).toBe("Note.rst");
    // Referrer's own format still wins when present
    expect(index.resolveLink("Note", "src.txt")).toBe("Note.txt");
    // An explicit suffix wins over the default order
    expect(index.resolveLink("Note", "Note.djot")).toBe("Note.djot");
    expect(index.resolveLink("Note", "Note.rst")).toBe("Note.rst");
  });

  it("does not regress Markdown referrers and honours explicit suffixes", async () => {
    const index = makeIndex({
      "a/Note.md": "# Md\n",
      "b/Note.adoc": "= Adoc\n",
      "Top.md": "# Md\n",
      "Top.adoc": "= Adoc\n",
      "a/src.md": "# Src\n",
    });
    await index.rebuildAll();
    expect(index.resolveLink("Note", "a/src.md")).toBe("a/Note.md");
    expect(index.resolveLink("Top", "a/src.md")).toBe("Top.md");
    expect(index.resolveLink("Top.md", "a/src.md")).toBe("Top.md");
    expect(index.resolveLink("Top.adoc", "a/src.md")).toBe("Top.adoc");
    expect(index.resolveLink("b/Note", "a/src.md")).toBe("b/Note.adoc");
    expect(index.resolveMarkdownLink("/Top", "a/src.md")).toBe("Top.md");
    expect(index.resolveMarkdownLink("./Note", "a/src.md")).toBe("a/Note.md");
  });

  it("never probes other extensions when an explicit suffix is not an exact hit", async () => {
    const index = makeIndex({
      "a/Note.md": "# Md\n",
      "Note.md": "# Md\n",
      "a/src.adoc": "= Src\n",
    });
    await index.rebuildAll();
    expect(index.resolveLink("a/Note.adoc", "a/src.adoc")).toBeNull();
    expect(index.resolveLink("a/Note.rst", "a/src.adoc")).toBeNull();
    expect(index.resolveLink("Note.adoc", "a/src.adoc")).toBeNull();
    // Extension-less links still probe normally (with same-folder priority).
    expect(index.resolveLink("a/Note", "a/src.adoc")).toBe("a/Note.md");
    expect(index.resolveLink("Note", "a/src.adoc")).toBe("a/Note.md");
  });

  it("honours explicit document suffixes in position-bearing markdown hrefs (#426)", async () => {
    const index = makeIndex({
      "a/from.md": "# From\n",
      "a/sub/Note.adoc": "= Adoc\n",
      "a/sub/Note.md": "# Md\n",
      "sub/Note.adoc": "= Root Adoc\n",
      "sub/Note.md": "# Root Md\n",
      "a/assets/diagram.svg": "<svg/>\n",
    });
    await index.rebuildAll();
    // Explicit suffix is authoritative: never strip it and probe the extension order.
    expect(index.resolveMarkdownLink("./sub/Note.adoc", "a/from.md")).toBe("a/sub/Note.adoc");
    expect(index.resolveMarkdownLink("./sub/Note.md", "a/from.md")).toBe("a/sub/Note.md");
    expect(index.resolveMarkdownLink("/sub/Note.adoc", "a/from.md")).toBe("sub/Note.adoc");
    expect(index.resolveMarkdownLink("/sub/Note.md", "a/from.md")).toBe("sub/Note.md");
    expect(index.resolveMarkdownLink("../sub/Note.adoc", "a/from.md")).toBe("sub/Note.adoc");
    // Anchors, queries and percent-encoding must not bypass exact suffix lookup.
    expect(index.resolveMarkdownLink("./sub/Note.adoc#intro", "a/from.md")).toBe("a/sub/Note.adoc");
    expect(index.resolveMarkdownLink("/sub/Note.adoc?v=1", "a/from.md")).toBe("sub/Note.adoc");
    expect(index.resolveMarkdownLink("./sub/Note%2Eadoc", "a/from.md")).toBe("a/sub/Note.adoc");
    expect(index.resolveMarkdownLink("./sub/Note.ADOC", "a/from.md")).toBe("a/sub/Note.adoc");
    // Missing explicit suffix never falls back to another document extension.
    expect(index.resolveMarkdownLink("./sub/Note.rst", "a/from.md")).toBeNull();
    expect(index.resolveMarkdownLink("/sub/Note.txt", "a/from.md")).toBeNull();
    // Attachment fallback and extension-less probing still work.
    expect(index.resolveMarkdownLink("./assets/diagram.svg", "a/from.md")).toBe(
      "a/assets/diagram.svg",
    );
    expect(index.resolveMarkdownLink("./sub/Note", "a/from.md")).toBe("a/sub/Note.md");
    expect(index.resolveMarkdownLink("/sub/Note", "a/from.md")).toBe("sub/Note.md");
  });
});

describe("cross-format three-state verdicts", () => {
  it("distinguishes resolved, broken and unresolved across formats", async () => {
    const files: Record<string, string> = {
      "guide.adoc": [
        "= Guide",
        "",
        "xref:Note.adoc[]",
        "xref:Page.md[]",
        "xref:Manual.rst[]",
        "xref:Missing.adoc[]",
        "xref:{undefined-attr}[]",
        "xref:a/Note.adoc[]",
        "xref:a/Note[]",
        "",
      ].join("\n"),
      "page.md": "# Page\n\n[[Note]]\n[[Ghost]]\n",
      "Note.adoc": "= Note\n",
      "Note.md": "# Note\n",
      "Page.md": "# Page\n",
      "Manual.rst": "Manual\n======\n",
      "a/Note.md": "# Note\n",
      "a/src.adoc": "= Src\n",
    };
    const index = makeIndex(files);
    await index.rebuildAll();
    const report = buildReferenceReport(notesOf(files), {
      resolveByKind: (link, from) => index.resolveByKind(link, from),
      files: Object.keys(files),
    });
    const status = (path: string, target: string) =>
      report.entries.find((e) => e.path === path && e.target === target)?.status;

    expect(status("guide.adoc", "Note.adoc")).toBe("resolved");
    expect(status("guide.adoc", "Page.md")).toBe("resolved");
    expect(status("guide.adoc", "Manual.rst")).toBe("resolved");
    expect(status("guide.adoc", "Missing.adoc")).toBe("broken");
    expect(status("guide.adoc", "a/Note.adoc")).toBe("broken");
    expect(status("guide.adoc", "a/Note")).toBe("resolved");
    expect(status("guide.adoc", "{undefined-attr}")).toBe("unresolved");
    // .adoc source resolves the bare wikilink to Note.adoc, not Note.md
    expect(index.resolveLink("Note", "guide.adoc")).toBe("Note.adoc");
    expect(status("page.md", "Note")).toBe("resolved");
    expect(status("page.md", "Ghost")).toBe("broken");
    expect(report.byStatus.resolved).toBeGreaterThan(0);
    expect(report.byStatus.broken).toBeGreaterThan(0);
    expect(report.byStatus.unresolved).toBeGreaterThan(0);
    expect(report.byFormat.adoc).toBeGreaterThan(0);
    expect(report.byFormat.md).toBeGreaterThan(0);
  });
});

describe("unresolved link fallback via compat workspace", () => {
  it("reports a missing target without creating any file or rewriting .adoc to .md", async () => {
    const seed = { "a.adoc": "= Title\n\nxref:Missing.adoc[]\n" };
    const events = new EventBus();
    const geode = new Vault(new MemoryVaultAdapter(seed), events);
    const metadata = new MetadataIndex(geode, events);
    await geode.load();
    await metadata.ensureFresh(Object.keys(seed));
    const handle = {
      vault: geode,
      metadata,
      workspace: new Workspace(events),
      commands: new CommandRegistry(),
      events,
      documents: new DocumentManager(geode, events),
    };
    const plugins = new PluginManager(handle);
    const ctx = createCompatContext(handle, plugins, geode);
    const create = vi.spyOn(geode, "create");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await ctx.workspace.openLinkText("Missing", "a.adoc");
      expect(create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("no file auto-created"));
      await ctx.workspace.openLinkText("Missing.md", "a.adoc");
      expect(create).not.toHaveBeenCalled();
      expect(geode.fileExists("Missing.md")).toBe(false);
      expect(geode.fileExists("Missing.adoc")).toBe(false);
    } finally {
      warn.mockRestore();
      ctx.dispose();
    }
  });
});

describe("format contract document consistency", () => {
  it("states the AsciiDoc-first order and the no-auto-create fallback", () => {
    const contract = readFileSync(
      resolve(process.cwd(), "docs/format-contract.adoc"),
      "utf8",
    );
    expect(contract).toContain("来源文件同格式 → `.adoc` → `.rst` / `.djot` → `.md` → `.txt`");
    expect(contract).toContain("带显式后缀却未精确命中时直接判未解析");
    expect(contract).toContain("再按 `.adoc` → `.rst` / `.djot` → `.md` → `.txt` 顺序探测");
    expect(contract).toContain("仅输出控制台警告并返回，不自动建文件");
    expect(contract).toContain("不得把 `.adoc` 链接改写成 `.md`");
  });
});
