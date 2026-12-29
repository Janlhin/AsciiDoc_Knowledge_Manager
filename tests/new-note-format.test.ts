// @vitest-environment jsdom
/**
 * Issue #258 — configurable default format for new notes (`.md` / `.adoc`).
 *
 * Pins the Store + localStorage persistence contract (default `.md`, invalid
 * values fall back to `.md`), the unified `resolveNewNoteExtension()` used by
 * `createNewNote` and the entry-point commands, and collision-safe naming.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { setLocale, t } from "@core/i18n";
import {
  createNewNote,
  newNoteFormat,
  resolveNewNoteExtension,
  setNewNoteFormat,
  setNewNoteFolder,
  setNewNoteLocation,
} from "@core/newNote";
import { registerExplorerCommands, type ExplorerApp } from "@features/explorer/explorerCommands";

const FORMAT_KEY = "geode.newNoteFormat";
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

async function freshVault(): Promise<Vault> {
  const vault = new Vault(new MemoryVaultAdapter({}), new EventBus());
  await vault.load();
  return vault;
}

beforeEach(() => {
  localStorage.clear();
  setNewNoteFormat(".md");
  setNewNoteLocation("root");
  setNewNoteFolder("");
});

describe("#258 new-note format setting", () => {
  it("defaults to .md when no value is persisted", async () => {
    localStorage.clear();
    vi.resetModules();
    const fresh = await import("@core/newNote");
    expect(fresh.newNoteFormat.get()).toBe(".md");
    expect(fresh.resolveNewNoteExtension()).toBe("md");
    expect(localStorage.getItem(FORMAT_KEY)).toBeNull();
  });

  it("persists .adoc to localStorage and restores it on a fresh module load (restart)", async () => {
    setNewNoteFormat(".adoc");
    expect(newNoteFormat.get()).toBe(".adoc");
    expect(resolveNewNoteExtension()).toBe("adoc");
    expect(localStorage.getItem(FORMAT_KEY)).toBe(".adoc");

    vi.resetModules();
    const reloaded = await import("@core/newNote");
    expect(reloaded.newNoteFormat.get()).toBe(".adoc");
    expect(reloaded.resolveNewNoteExtension()).toBe("adoc");
  });

  it("falls back to .md for invalid persisted values", async () => {
    for (const invalid of [".txt", "adoc", "MD", "", "  .adoc  "]) {
      localStorage.setItem(FORMAT_KEY, invalid);
      vi.resetModules();
      const reloaded = await import("@core/newNote");
      expect(reloaded.newNoteFormat.get(), `value: ${invalid}`).toBe(".md");
      expect(reloaded.resolveNewNoteExtension(), `value: ${invalid}`).toBe("md");
    }
  });

  it("createNewNote honours the configured format and collision increments", async () => {
    const vault = await freshVault();
    const first = await createNewNote(vault, "Untitled", null);
    expect(first).toBe("Untitled.md");

    setNewNoteFormat(".adoc");
    const second = await createNewNote(vault, "Untitled", null);
    expect(second).toBe("Untitled.adoc");
    const third = await createNewNote(vault, "Untitled", null);
    expect(third).toBe("Untitled 1.adoc");

    setNewNoteLocation("folder");
    setNewNoteFolder("Notes");
    const inFolder = await createNewNote(vault, "Idea", null);
    expect(inFolder).toBe("Notes/Idea.adoc");
  });

  it("file-explorer:new-file-in-new-pane uses the configured format", async () => {
    const commands = new CommandRegistry();
    const uniquePath = vi.fn(() => "Untitled.adoc");
    const create = vi.fn(async () => {});
    const openFile = vi.fn();
    const app = {
      vault: { uniquePath, create },
      workspace: { splitActivePane: () => "pane-1", openFile },
      commands,
    } as unknown as ExplorerApp;
    registerExplorerCommands(app);
    const cmd = commands.list().find((c) => c.id === "file-explorer:new-file-in-new-pane");
    expect(cmd).toBeDefined();

    setNewNoteFormat(".adoc");
    await cmd!.callback();
    expect(uniquePath).toHaveBeenCalledWith("", "Untitled", "adoc");
    expect(create).toHaveBeenCalledWith("Untitled.adoc", "");
    expect(openFile).toHaveBeenCalledWith("Untitled.adoc", { paneId: "pane-1" });

    setNewNoteFormat(".md");
    uniquePath.mockReturnValue("Untitled.md");
    await cmd!.callback();
    expect(uniquePath).toHaveBeenLastCalledWith("", "Untitled", "md");
  });

  it("every new-note entry passes resolveNewNoteExtension() to uniquePath", () => {
    const entries = [
      "src/app/App.tsx",
      "src/features/explorer/Explorer.tsx",
      "src/features/explorer/explorerCommands.ts",
      "src/core/newNote.ts",
      "src/core/uniqueNote.ts",
      "src/features/editor/noteComposerCommands.ts",
      "src/features/palette/TemplateSelector.tsx",
    ];
    for (const entry of entries) {
      expect(read(entry)).toContain("resolveNewNoteExtension()");
    }
    // no new-note creation call still relies on uniquePath's implicit "md" default
    expect(read("src/app/App.tsx")).not.toMatch(/uniquePath\("", "Untitled"\)/);
    expect(read("src/features/explorer/Explorer.tsx")).not.toMatch(/uniquePath\(dest, "Untitled"\)/);
    expect(read("src/features/explorer/explorerCommands.ts")).not.toMatch(/uniquePath\("", "Untitled"\)/);
  });

  it("has en/zh labels for the new setting", () => {
    setLocale("en");
    expect(t("settings.newNoteFormat")).toBe("Default format for new notes");
    expect(t("settings.newNoteFormatMd")).toContain(".md");
    expect(t("settings.newNoteFormatAdoc")).toContain(".adoc");
    setLocale("zh");
    expect(t("settings.newNoteFormat")).toBe("新笔记默认格式");
    setLocale("system");
  });
});
