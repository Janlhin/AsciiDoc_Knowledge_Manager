// @vitest-environment jsdom
/**
 * Issue #74: docs/format-contract.adoc §6/§8 — the Obsidian compat shim must
 * reject writes that would silently convert between Markdown and AsciiDoc, and
 * .adoc edits must reach plugin metadata listeners.
 */
import { describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { MetadataIndex } from "@core/metadata";
import { Workspace } from "@core/workspace";
import { DocumentManager } from "@core/documents";
import { CommandRegistry } from "@core/commands";
import { PluginManager } from "@core/plugins";
import { FileRegistry, TFile } from "@compat/obsidian/files";
import { Vault as ObsidianVault } from "@compat/obsidian/vault";
import { createCompatContext } from "@compat/obsidian/context";
import {
  assertBinaryWriteAllowed,
  assertDeleteAllowed,
  assertRenameAllowed,
  assertTextWriteAllowed,
} from "@compat/obsidian/write-gate";

const ADOC = ":spec: target.adoc\n\nxref:{spec}[]\ninclude::parts/a.adoc[]\n";

async function makeShim(seed: Record<string, string>) {
  const geode = new Vault(new MemoryVaultAdapter(seed), new EventBus());
  await geode.load();
  const registry = new FileRegistry();
  const shim = new ObsidianVault(geode, registry);
  registry.attach(shim);
  registry.rebuildFromVault(geode);
  return { geode, registry, shim };
}

describe("format-contract write gate (pure rules)", () => {
  it("allows pure Markdown into .md", () => {
    expect(() => assertTextWriteAllowed("Note.md", "# Title\n[[Note]] text")).not.toThrow();
  });

  it("rejects AsciiDoc constructs written into .md", () => {
    expect(() => assertTextWriteAllowed("Note.md", "xref:target.adoc[]")).toThrow(
      /AsciiDoc constructs/,
    );
    expect(() => assertTextWriteAllowed("Note.md", "include::parts/a.adoc[]")).toThrow(
      /AsciiDoc constructs/,
    );
  });

  it("rejects a Markdown transform that drops AsciiDoc constructs", () => {
    expect(() => assertTextWriteAllowed("a.adoc", "[[target]]", ADOC, true)).toThrow(
      /drop AsciiDoc constructs/,
    );
  });

  it("rejects Markdown-only links written into .adoc", () => {
    expect(() => assertTextWriteAllowed("a.adoc", "[[Note#Heading|Alias]]")).toThrow(
      /Markdown-only links/,
    );
  });

  it("allows plain AsciiDoc text and .txt writes", () => {
    expect(() => assertTextWriteAllowed("a.adoc", "= Title\n\nplain text\n")).not.toThrow();
    expect(() => assertTextWriteAllowed("a.txt", "whatever")).not.toThrow();
  });

  it("rejects cross-format rename but allows same-format rename", () => {
    expect(() => assertRenameAllowed("a.adoc", "a.md")).toThrow(/cross-format rename/);
    expect(() => assertRenameAllowed("a.md", "a.txt")).toThrow(/cross-format rename/);
    expect(() => assertRenameAllowed("a.adoc", "b.adoc")).not.toThrow();
  });

  it("rejects plugin deletion of .adoc sources", () => {
    expect(() => assertDeleteAllowed("a.adoc")).toThrow(/deletion of \.adoc/);
    expect(() => assertDeleteAllowed("a.md")).not.toThrow();
  });

  it("rejects binary writes to note files", () => {
    expect(() => assertBinaryWriteAllowed("a.adoc")).toThrow(/binary write to note/);
    expect(() => assertBinaryWriteAllowed("assets/a.png")).not.toThrow();
  });
});

describe("format-contract write gate (compat shim)", () => {
  it("blocks a plugin modify() that would rewrite .adoc as Markdown", async () => {
    const { geode, registry, shim } = await makeShim({ "a.adoc": ADOC });
    const file = registry.getFile("a.adoc") as TFile;
    await expect(shim.modify(file, "[[target]]")).rejects.toThrow(/drop AsciiDoc constructs/);
    expect(await geode.read("a.adoc")).toBe(ADOC);
  });

  it("blocks plugin adapter.write() of AsciiDoc syntax into .md", async () => {
    const { geode, shim } = await makeShim({ "Note.md": "# Title\n" });
    await expect(shim.adapter.write("Note.md", "xref:target.adoc[]")).rejects.toThrow(
      /AsciiDoc constructs/,
    );
    expect(await geode.read("Note.md")).toBe("# Title\n");
  });

  it("allows a pure Markdown create through the shim", async () => {
    const { shim } = await makeShim({});
    const file = await shim.create("New.md", "# New\n");
    expect(file.extension).toBe("md");
  });

  it("blocks cross-format rename through the shim", async () => {
    const { geode, registry, shim } = await makeShim({ "a.adoc": ADOC });
    const file = registry.getFile("a.adoc") as TFile;
    await expect(shim.rename(file, "a.md")).rejects.toThrow(/cross-format rename/);
    expect(await geode.read("a.adoc")).toBe(ADOC);
  });
});

async function makeContext(seed: Record<string, string>) {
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
  return { events, geode, ctx };
}

describe("metadata event compensation", () => {
  it("forwards .adoc create/modify to metadataCache changed/resolve", async () => {
    const { events, ctx } = await makeContext({ "a.adoc": "= Title\n" });
    const changed = vi.fn();
    const resolved = vi.fn();
    ctx.metadataCache.on("changed", changed);
    ctx.metadataCache.on("resolve", resolved);
    try {
      events.emit("file:modified", { path: "a.adoc" });
      events.emit("metadata:updated", {});
      expect(changed).toHaveBeenCalledTimes(1);
      expect(resolved).toHaveBeenCalledTimes(1);
    } finally {
      ctx.dispose();
    }
  });

  it("does not auto-create a ghost .md for an unresolved openLinkText", async () => {
    const { geode, ctx } = await makeContext({ "a.adoc": "= Title\n\nxref:Missing.adoc[]\n" });
    const create = vi.spyOn(geode, "create");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await ctx.workspace.openLinkText("Missing", "a.adoc");
      await ctx.workspace.openLinkText("Missing.md", "a.adoc");
      expect(create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("no file auto-created"));
      expect(geode.fileExists("Missing.md")).toBe(false);
      expect(geode.fileExists("Missing.adoc")).toBe(false);
    } finally {
      warn.mockRestore();
      ctx.dispose();
    }
  });

  it("keeps explicit note creation working through the compat vault", async () => {
    const { geode, ctx } = await makeContext({ "a.adoc": "= Title\n" });
    try {
      const created = await ctx.vault.create("New.adoc", "= New\n");
      expect(created.extension).toBe("adoc");
      expect(await geode.read("New.adoc")).toBe("= New\n");
    } finally {
      ctx.dispose();
    }
  });
});
