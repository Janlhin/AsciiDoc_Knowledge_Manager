// @vitest-environment jsdom
/**
 * Issue #423: unique-note path preview and template path must agree with the
 * actual new-note format (`resolveNewNoteExtension()`, default `.adoc`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { setNewNoteFormat, type NewNoteFormat } from "@core/newNote";
import {
  createUniqueNote,
  setUniqueNoteFolder,
  setUniqueNoteFormat,
  setUniqueNoteTemplate,
  uniqueNotePathPreview,
} from "@core/uniqueNote";
import { MemoryVaultAdapter, Vault, type Workspace } from "@core/vault";

const FORMATS: readonly [NewNoteFormat, string][] = [
  [".adoc", "adoc"],
  [".md", "md"],
  [".rst", "rst"],
  [".djot", "djot"],
  [".txt", "txt"],
];
const DATE = new Date(2026, 11, 31, 12, 34, 56);

async function freshVault(files: Record<string, string> = {}): Promise<Vault> {
  const vault = new Vault(new MemoryVaultAdapter(files), new EventBus());
  await vault.load();
  return vault;
}

function fakeWorkspace(): { workspace: Workspace; opened: string[] } {
  const opened: string[] = [];
  const workspace = { openFile: (path: string) => opened.push(path) } as unknown as Workspace;
  return { workspace, opened };
}

beforeEach(() => {
  localStorage.clear();
  setNewNoteFormat(".adoc");
  setUniqueNoteFolder("");
  setUniqueNoteFormat("YYYYMMDDHHmmss");
  setUniqueNoteTemplate("");
});

describe("unique-note extension consistency (issue #423)", () => {
  it("uniqueNotePathPreview matches the created note's extension for every format", async () => {
    for (const [format, ext] of FORMATS) {
      setNewNoteFormat(format);
      const preview = uniqueNotePathPreview(DATE);
      expect(preview, `preview for ${format}`).toBe(`20261231123456.${ext}`);

      const vault = await freshVault();
      const { workspace, opened } = fakeWorkspace();
      const created = await createUniqueNote(vault, workspace, DATE);
      expect(created, `create for ${format}`).toBe(preview);
      expect(opened).toEqual([preview]);
    }
  });

  it("uniqueNotePathPreview honors the configured unique-note folder and format", () => {
    setNewNoteFormat(".adoc");
    setUniqueNoteFolder("Notes/Zettel");
    setUniqueNoteFormat("YYYYMMDD");
    expect(uniqueNotePathPreview(DATE)).toBe("Notes/Zettel/20261231.adoc");
    setNewNoteFormat(".md");
    expect(uniqueNotePathPreview(DATE)).toBe("Notes/Zettel/20261231.md");
  });

  it("recognizes an explicit .adoc template path without appending .md", async () => {
    setNewNoteFormat(".adoc");
    setUniqueNoteTemplate("templates/foo.adoc");
    const vault = await freshVault({ "templates/foo.adoc": "= {{title}}\n" });
    const { workspace } = fakeWorkspace();
    const created = await createUniqueNote(vault, workspace, DATE);
    expect(created).toBe("20261231123456.adoc");
    expect(await vault.read(created!)).toBe("= 20261231123456\n");
  });

  it("recognizes explicit doc extensions for all five formats", async () => {
    for (const [, ext] of FORMATS) {
      setUniqueNoteTemplate(`templates/tpl.${ext}`);
      const vault = await freshVault({ [`templates/tpl.${ext}`]: "BODY-{{title}}" });
      const { workspace } = fakeWorkspace();
      const created = await createUniqueNote(vault, workspace, DATE);
      expect(await vault.read(created!), `template .${ext}`).toBe("BODY-20261231123456");
    }
  });

  it("resolves an extension-less template using the active new-note format", async () => {
    for (const [format, ext] of FORMATS) {
      setNewNoteFormat(format);
      setUniqueNoteTemplate("templates/foo");
      const vault = await freshVault({ [`templates/foo.${ext}`]: `${ext}:{{title}}` });
      const { workspace } = fakeWorkspace();
      const created = await createUniqueNote(vault, workspace, DATE);
      expect(created).toBe(`20261231123456.${ext}`);
      expect(await vault.read(created!)).toBe(`${ext}:20261231123456`);
    }
  });

  it("does not read a template whose extension mismatches an explicit template path", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    setNewNoteFormat(".md");
    setUniqueNoteTemplate("templates/foo.adoc");
    const vault = await freshVault({
      "templates/foo.adoc": "ADOC-{{title}}",
      "templates/foo.md": "MD-{{title}}",
    });
    const { workspace } = fakeWorkspace();
    const created = await createUniqueNote(vault, workspace, DATE);
    expect(await vault.read(created!)).toBe("ADOC-20261231123456");
    err.mockRestore();
  });
});
