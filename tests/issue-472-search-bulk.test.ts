// @vitest-environment jsdom
/**
 * Issue #472 — search-result multi-select bulk operations.
 *
 * Covers the core batch engine (add tag / set property / move to folder /
 * export), its data-safety contract (serial, flushAll + ensureFresh, open
 * buffer is the source of truth, per-file success/failure summary, no delete)
 * and the `adkm.search.confirmBatchSize` setting (default 10, second confirm
 * above the threshold).
 */
import { describe, expect, it } from "vitest";
import { DocumentManager } from "@core/documents";
import { EventBus } from "@core/events";
import { MetadataIndex, parseDocument } from "@core/metadata";
import type { FolderNode } from "@core/types";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import {
  buildBulkExportText,
  bulkAddTags,
  bulkExportNotes,
  bulkMoveFiles,
  bulkSetProperty,
  type BulkDeps,
} from "@core/searchBulk";
import {
  coerceConfirmBatchSize,
  DEFAULT_SEARCH_CONFIRM_BATCH_SIZE,
  getSearchConfirmBatchSize,
  needsBatchConfirm,
  SEARCH_CONFIRM_BATCH_SIZE_KEY,
  setSearchConfirmBatchSize,
} from "@core/searchBulkSettings";
import { listFolderPaths } from "@core/explorerMove";

async function setup(seed: Record<string, string>) {
  const events = new EventBus();
  const adapter = new MemoryVaultAdapter(seed);
  const vault = new Vault(adapter, events);
  await vault.load();
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  const documents = new DocumentManager(vault, events);
  const deps: BulkDeps = { vault, metadata, documents };
  return { deps, vault, metadata, documents };
}

function reasons(result: { results: Array<{ path: string; ok: boolean; changed: boolean; reason?: string }> }) {
  return result.results.map((r) => `${r.path}:${r.ok ? "ok" : "fail"}:${r.changed ? "changed" : "same"}:${r.reason ?? ""}`);
}

describe("#472 bulkAddTags", () => {
  it("adds a tag to the markdown frontmatter tags list (creating the list/block when absent)", async () => {
    const { deps, vault } = await setup({
      "a.md": "---\ntitle: A\ntags:\n  - existing\n---\n\n# A\n\nbody\n",
      "b.md": "just body\n",
    });
    const result = await bulkAddTags(deps, ["a.md", "b.md"], "project");
    expect(reasons(result)).toEqual(["a.md:ok:changed:", "b.md:ok:changed:"]);
    const a = await vault.readFresh("a.md");
    expect(a).toContain("  - existing\n  - project\n");
    expect(a).toContain("title: A");
    expect(parseDocument("a.md", a).tags.map((t) => t.tag)).toEqual(
      expect.arrayContaining(["existing", "project"]),
    );
    const b = await vault.readFresh("b.md");
    expect(b.startsWith("---\ntags:\n  - project\n---\n")).toBe(true);
    expect(b).toContain("just body");
  });

  it("normalizes a leading '#' and treats an existing tag as unchanged", async () => {
    const { deps, vault } = await setup({
      "a.md": "---\ntags:\n  - project\n---\nbody\n",
    });
    const result = await bulkAddTags(deps, ["a.md"], "#project");
    expect(reasons(result)).toEqual(["a.md:ok:same:unchanged"]);
    expect(await vault.readFresh("a.md")).toBe("---\ntags:\n  - project\n---\nbody\n");
  });

  it("adds a tag to an AsciiDoc :tags: line and inserts one after the title when missing", async () => {
    const { deps, vault } = await setup({
      "n.adoc": "= Note\n:tags: existing\n\n#highlight# body\n",
      "m.adoc": "= Title\n\nbody\n",
    });
    const result = await bulkAddTags(deps, ["n.adoc", "m.adoc"], "project");
    expect(reasons(result)).toEqual(["n.adoc:ok:changed:", "m.adoc:ok:changed:"]);
    const n = await vault.readFresh("n.adoc");
    expect(n).toBe("= Note\n:tags: existing, project\n\n#highlight# body\n");
    expect(n).toContain("#highlight#");
    expect(parseDocument("n.adoc", n).tags.map((t) => t.tag)).toEqual(["existing", "project"]);
    const m = await vault.readFresh("m.adoc");
    expect(m).toBe("= Title\n:tags: project\n\nbody\n");
    expect(parseDocument("m.adoc", m).tags.map((t) => t.tag)).toEqual(["project"]);
  });

  it("rejects an invalid tag without touching any file", async () => {
    const { deps, vault } = await setup({ "a.md": "body\n" });
    for (const bad of ["", "   ", "#", "bad tag", "a//b"]) {
      const result = await bulkAddTags(deps, ["a.md"], bad);
      expect(result.error).toBe("invalid-tag");
      expect(result.results).toEqual([]);
    }
    expect(await vault.readFresh("a.md")).toBe("body\n");
  });

  it("reports a per-file failure for an opaque tags entry and missing files, continuing with the rest", async () => {
    const { deps, vault } = await setup({
      "bad.md": "---\ntags: [a, [b]]\n---\nbody\n",
      "good.md": "body\n",
    });
    const result = await bulkAddTags(deps, ["bad.md", "gone.md", "good.md"], "project");
    expect(result.results).toHaveLength(3);
    expect(result.results[0]).toMatchObject({ path: "bad.md", ok: false, changed: false, reason: "unwritable" });
    expect(result.results[1]).toMatchObject({ path: "gone.md", ok: false, changed: false, reason: "missing" });
    expect(result.results[2]).toMatchObject({ path: "good.md", ok: true, changed: true });
    expect(await vault.readFresh("good.md")).toContain("project");
  });
});

describe("#472 bulkSetProperty", () => {
  it("sets a markdown frontmatter property (new key, existing key, new block)", async () => {
    const { deps, vault } = await setup({
      "a.md": "---\ntitle: A\n---\nbody\n",
      "b.md": "body\n",
    });
    const result = await bulkSetProperty(deps, ["a.md", "b.md"], "status", "draft");
    expect(reasons(result)).toEqual(["a.md:ok:changed:", "b.md:ok:changed:"]);
    const a = await vault.readFresh("a.md");
    expect(a).toContain("title: A\n");
    expect(a).toContain("status: draft\n");
    const b = await vault.readFresh("b.md");
    expect(b.startsWith("---\nstatus: draft\n---\n")).toBe(true);
    // existing key keeps its authored casing but takes the new value
    const update = await bulkSetProperty(deps, ["a.md"], "Title", "B");
    expect(update.results[0]).toMatchObject({ ok: true, changed: true });
    const a2 = await vault.readFresh("a.md");
    expect(a2).toContain("title: B\n");
    expect(a2).not.toContain("Title: B");
  });

  it("sets an AsciiDoc header attribute (insert + update)", async () => {
    const { deps, vault } = await setup({
      "n.adoc": "= Note\n:status: old\n\nbody\n",
      "m.adoc": "= Title\n\nbody\n",
    });
    const result = await bulkSetProperty(deps, ["n.adoc", "m.adoc"], "status", "draft");
    expect(reasons(result)).toEqual(["n.adoc:ok:changed:", "m.adoc:ok:changed:"]);
    expect(await vault.readFresh("n.adoc")).toBe("= Note\n:status: draft\n\nbody\n");
    expect(await vault.readFresh("m.adoc")).toBe("= Title\n:status: draft\n\nbody\n");
  });

  it("rejects an empty key and reports non-insertable keys per file", async () => {
    const { deps } = await setup({ "a.md": "body\n", "n.adoc": "= T\n\nbody\n" });
    expect((await bulkSetProperty(deps, ["a.md"], "   ", "x")).error).toBe("invalid-key");
    const result = await bulkSetProperty(deps, ["a.md", "n.adoc"], "bad key", "x");
    // "bad key" is valid frontmatter YAML but not an AsciiDoc attribute name
    expect(result.results[0]).toMatchObject({ path: "a.md", ok: true });
    expect(result.results[1]).toMatchObject({ path: "n.adoc", ok: false, reason: "unwritable" });
  });
});

describe("#472 bulkMoveFiles", () => {
  it("moves files into the target folder, skipping collisions without overwriting", async () => {
    const { deps, vault } = await setup({
      "a.md": "top a\n",
      "b.md": "top b\n",
      "sub/c.md": "nested c\n",
      "dest/a.md": "existing dest a\n",
    });
    const result = await bulkMoveFiles(deps, ["a.md", "b.md", "sub/c.md"], "dest");
    expect(reasons(result)).toEqual([
      "a.md:fail:same:collision",
      "b.md:ok:changed:",
      "sub/c.md:ok:changed:",
    ]);
    expect(await vault.readFresh("dest/a.md")).toBe("existing dest a\n"); // never overwritten
    expect(vault.fileExists("a.md")).toBe(true);
    expect(vault.fileExists("dest/b.md")).toBe(true);
    expect(vault.fileExists("b.md")).toBe(false);
    expect(vault.fileExists("dest/c.md")).toBe(true);
    expect(vault.fileExists("sub/c.md")).toBe(false);
  });

  it("treats same-folder targets as unchanged and supports moving to the vault root", async () => {
    const { deps, vault } = await setup({ "dest/a.md": "x\n" });
    const same = await bulkMoveFiles(deps, ["dest/a.md"], "dest");
    expect(reasons(same)).toEqual(["dest/a.md:ok:same:unchanged"]);
    const root = await bulkMoveFiles(deps, ["dest/a.md"], "");
    expect(reasons(root)).toEqual(["dest/a.md:ok:changed:"]);
    expect(vault.fileExists("a.md")).toBe(true);
    expect(vault.fileExists("dest/a.md")).toBe(false);
  });

  it("rejects an unknown target folder and reports a missing source file", async () => {
    const { deps } = await setup({ "a.md": "x\n" });
    expect((await bulkMoveFiles(deps, ["a.md"], "nope")).error).toBe("invalid-target");
    const missing = await bulkMoveFiles(deps, ["gone.md"], "");
    expect(missing.results[0]).toMatchObject({ path: "gone.md", ok: false, reason: "missing" });
  });
});

describe("#472 bulkExportNotes", () => {
  it("bundles the selected notes and saves through the injected saver", async () => {
    const { deps } = await setup({ "a.md": "alpha body\n", "sub/b.adoc": "= B\n\nbeta\n" });
    const calls: Array<{ content: string; name: string }> = [];
    const result = await bulkExportNotes(deps, ["a.md", "sub/b.adoc"], async (content, opts) => {
      calls.push({ content, name: opts.suggestedName });
      return "saved";
    });
    expect(result.saved).toBe("saved");
    expect(result.results.map((r) => `${r.path}:${r.ok}`)).toEqual(["a.md:true", "sub/b.adoc:true"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].content).toBe(
      buildBulkExportText([
        { path: "a.md", content: "alpha body\n" },
        { path: "sub/b.adoc", content: "= B\n\nbeta\n" },
      ]),
    );
    expect(calls[0].content).toContain("# a.md");
    expect(calls[0].content).toContain("alpha body");
    expect(calls[0].content).toContain("# sub/b.adoc");
    expect(calls[0].content).toContain("beta");
    expect(calls[0].name).toMatch(/\.md$/);
  });

  it("reports missing files per file and returns 'cancelled' when the save dialog is dismissed", async () => {
    const { deps } = await setup({ "a.md": "alpha\n" });
    let seen = 0;
    const result = await bulkExportNotes(deps, ["gone.md", "a.md"], async () => {
      seen++;
      return "cancelled";
    });
    expect(result.saved).toBe("cancelled");
    expect(result.results[0]).toMatchObject({ path: "gone.md", ok: false, reason: "missing" });
    expect(result.results[1]).toMatchObject({ path: "a.md", ok: true });
    expect(seen).toBe(1);
  });

  it("does not call the saver when every file failed to read", async () => {
    const { deps } = await setup({});
    let seen = 0;
    const result = await bulkExportNotes(deps, ["gone.md"], async () => {
      seen++;
      return "saved";
    });
    expect(result.saved).toBe("failed");
    expect(result.results[0]).toMatchObject({ path: "gone.md", ok: false, reason: "missing" });
    expect(seen).toBe(0);
  });
});

describe("#472 write discipline (serial + flushAll + ensureFresh + open buffer)", () => {
  it("captures once per run (flushAll → ensureFresh), writes serially and re-reads fresh per run", async () => {
    const files = new Map([
      ["a.md", "body a\n"],
      ["b.md", "body b\n"],
    ]);
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const vault = {
      readFresh: async (p: string) => files.get(p) ?? "",
      modify: async (p: string, text: string) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 2));
        files.set(p, text);
        active--;
      },
      fileExists: (p: string) => files.has(p),
    } as unknown as Vault;
    const documents = {
      flushAll: async () => {
        order.push("flushAll");
      },
      getOpenPaths: () => [],
      get: () => null,
    } as unknown as DocumentManager;
    const metadata = {
      ensureFresh: async () => {
        order.push("ensureFresh");
      },
    } as unknown as MetadataIndex;
    const deps: BulkDeps = { vault, metadata, documents };

    const [first, second] = await Promise.all([
      bulkAddTags(deps, ["a.md", "b.md"], "one"),
      bulkAddTags(deps, ["a.md", "b.md"], "two"),
    ]);
    expect(first.results.every((r) => r.ok)).toBe(true);
    expect(second.results.every((r) => r.ok)).toBe(true);
    expect(order).toEqual(["flushAll", "ensureFresh", "flushAll", "ensureFresh"]);
    expect(maxActive).toBe(1);
    for (const f of ["a.md", "b.md"]) {
      expect(files.get(f)).toContain("one");
      expect(files.get(f)).toContain("two");
    }
  });

  it("edits an open buffer through its DocumentHandle and never loses unsaved editor text", async () => {
    const { deps, documents, vault } = await setup({
      "open.md": "---\ntitle: A\n---\nbody\n",
    });
    const handle = await documents.acquire("open.md");
    const len = handle.getText().length;
    handle.applyExternalEdits([{ from: len, to: len, insert: "typed\n" }]);
    expect(await vault.readFresh("open.md")).not.toContain("typed"); // still unsaved on disk

    const result = await bulkAddTags(deps, ["open.md"], "project");
    expect(result.results[0]).toMatchObject({ path: "open.md", ok: true, changed: true });
    expect(handle.getText()).toContain("typed");
    expect(handle.getText()).toContain("project");
    await documents.flushAll();
    const onDisk = await vault.readFresh("open.md");
    expect(onDisk).toContain("typed");
    expect(onDisk).toContain("project");
    expect(onDisk).toContain("title: A");
  });

  it("does not expose any batch delete operation", async () => {
    const mod = await import("@core/searchBulk");
    expect(Object.keys(mod).filter((k) => /delete|remove|trash/i.test(k))).toEqual([]);
  });
});

describe("#472 adkm.search.confirmBatchSize setting", () => {
  it("defaults to 10 and coerces invalid values back to the default", () => {
    expect(SEARCH_CONFIRM_BATCH_SIZE_KEY).toBe("adkm.search.confirmBatchSize");
    expect(DEFAULT_SEARCH_CONFIRM_BATCH_SIZE).toBe(10);
    expect(getSearchConfirmBatchSize()).toBe(10);
    for (const bad of [undefined, null, "", "abc", NaN, -1, Infinity]) {
      expect(coerceConfirmBatchSize(bad)).toBe(10);
    }
    expect(coerceConfirmBatchSize(0)).toBe(0);
    expect(coerceConfirmBatchSize("25")).toBe(25);
    expect(coerceConfirmBatchSize(3.9)).toBe(3);
  });

  it("persists to localStorage and requires a second confirmation only when count exceeds the limit", () => {
    localStorage.clear();
    expect(setSearchConfirmBatchSize(25)).toBe(25);
    expect(localStorage.getItem("adkm.search.confirmBatchSize")).toBe("25");
    expect(getSearchConfirmBatchSize()).toBe(25);
    expect(needsBatchConfirm(10)).toBe(false); // at the threshold: normal single confirm
    expect(needsBatchConfirm(25)).toBe(false);
    expect(needsBatchConfirm(26)).toBe(true);
    expect(needsBatchConfirm(11, 10)).toBe(true);
    expect(setSearchConfirmBatchSize(-5)).toBe(10);
    expect(localStorage.getItem("adkm.search.confirmBatchSize")).toBe("10");
    expect(setSearchConfirmBatchSize(0)).toBe(0);
    expect(needsBatchConfirm(1)).toBe(true);
    setSearchConfirmBatchSize(10);
  });
});

describe("#472 listFolderPaths", () => {
  it("returns every vault folder in depth-first order", () => {
    const leaf = (path: string, name: string): FolderNode => ({
      kind: "folder",
      path,
      name,
      children: [],
    });
    const tree: FolderNode = {
      kind: "folder",
      path: "",
      name: "",
      children: [
        { kind: "file", path: "a.md", name: "a.md", basename: "a", extension: "md", size: 1, mtime: 1 },
        { ...leaf("archive", "archive"), children: [leaf("archive/2025", "2025")] } as FolderNode,
        leaf("dest", "dest"),
      ],
    };
    expect(listFolderPaths(tree)).toEqual(["archive", "archive/2025", "dest"]);
  });
});
