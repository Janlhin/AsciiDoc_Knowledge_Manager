// @vitest-environment jsdom
/**
 * Configurable default format for newly created notes (AsciiDoc by default,
 * with Markdown, reStructuredText, Djot and plain text as user choices).
 *
 * Pins the Store + localStorage persistence contract (default `.adoc`, invalid
 * values fall back to `.adoc`), the unified `resolveNewNoteExtension()` used by
 * `createNewNote` and every entry-point command, and collision-safe naming.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { setLocale, t } from "@core/i18n";
import { zhHant } from "@core/i18n/dict.zhHant";
import {
  coerceNewNoteFormat,
  createNewNote,
  setNewNoteFormat,
  setNewNoteFolder,
  setNewNoteLocation,
} from "@core/newNote";
import { registerExplorerCommands, type ExplorerApp } from "@features/explorer/explorerCommands";

const FORMAT_KEY = "geode.newNoteFormat";
const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const ALL_FORMATS = [
  [".adoc", "adoc"],
  [".md", "md"],
  [".rst", "rst"],
  [".djot", "djot"],
  [".txt", "txt"],
] as const;

async function freshVault(): Promise<Vault> {
  const vault = new Vault(new MemoryVaultAdapter({}), new EventBus());
  await vault.load();
  return vault;
}

beforeEach(() => {
  localStorage.clear();
  setNewNoteFormat(".adoc");
  setNewNoteLocation("root");
  setNewNoteFolder("");
});

describe("new-note format setting", () => {
  it("defaults to .adoc on a fresh install with no persisted value", async () => {
    localStorage.clear();
    vi.resetModules();
    const fresh = await import("@core/newNote");
    expect(fresh.newNoteFormat.get()).toBe(".adoc");
    expect(fresh.resolveNewNoteExtension()).toBe("adoc");
    expect(fresh.coerceNewNoteFormat("")).toBe(".adoc");
    expect(localStorage.getItem(FORMAT_KEY)).toBeNull();
  });

  it("persists each of the five formats and restores it on a fresh module load (restart)", async () => {
    vi.resetModules();
    const fresh = await import("@core/newNote");
    for (const [format, ext] of ALL_FORMATS) {
      fresh.setNewNoteFormat(format);
      expect(fresh.newNoteFormat.get()).toBe(format);
      expect(fresh.resolveNewNoteExtension()).toBe(ext);
      expect(localStorage.getItem(FORMAT_KEY)).toBe(format);

      vi.resetModules();
      const reloaded = await import("@core/newNote");
      expect(reloaded.newNoteFormat.get()).toBe(format);
      expect(reloaded.resolveNewNoteExtension()).toBe(ext);
    }
  });

  it("falls back to .adoc for invalid persisted or UI-supplied values", async () => {
    const invalid = ["adoc", "MD", ".RST", ".DJOT", ".pdf", "", "  .adoc  "];
    for (const value of invalid) {
      expect(coerceNewNoteFormat(value), `coerce: ${value}`).toBe(".adoc");
      localStorage.setItem(FORMAT_KEY, value);
      vi.resetModules();
      const reloaded = await import("@core/newNote");
      expect(reloaded.newNoteFormat.get(), `value: ${value}`).toBe(".adoc");
      expect(reloaded.resolveNewNoteExtension(), `value: ${value}`).toBe("adoc");
    }
  });

  it("Vault.uniquePath defaults to adoc and keeps explicit extensions unchanged", async () => {
    const vault = await freshVault();
    expect(vault.uniquePath("", "Untitled")).toBe("Untitled.adoc");
    expect(vault.uniquePath("Notes", "Idea")).toBe("Notes/Idea.adoc");
    expect(vault.uniquePath("", "Readme", "md")).toBe("Readme.md");
    expect(vault.uniquePath("", "LICENSE", "")).toBe("LICENSE");
  });

  it("createNewNote honours every configured format and collision increments", async () => {
    const vault = await freshVault();
    for (const [format, ext] of ALL_FORMATS) {
      setNewNoteFormat(format);
      const base = `Note-${ext}`;
      expect(await createNewNote(vault, base, null)).toBe(`${base}.${ext}`);
      expect(await createNewNote(vault, base, null)).toBe(`${base} 1.${ext}`);
    }

    setNewNoteFormat(".adoc");
    setNewNoteLocation("folder");
    setNewNoteFolder("Notes");
    expect(await createNewNote(vault, "Idea", null)).toBe("Notes/Idea.adoc");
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

    for (const [format, ext] of ALL_FORMATS) {
      setNewNoteFormat(format);
      uniquePath.mockReturnValue(`Untitled.${ext}`);
      await cmd!.callback();
      expect(uniquePath).toHaveBeenLastCalledWith("", "Untitled", ext);
      expect(create).toHaveBeenLastCalledWith(`Untitled.${ext}`, "");
      expect(openFile).toHaveBeenLastCalledWith(`Untitled.${ext}`, { paneId: "pane-1" });
    }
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
    expect(read("src/core/vault.ts")).toContain('uniquePath(folder: string, base: string, ext = "adoc")');
    expect(read("src/app/App.tsx")).not.toMatch(/uniquePath\("", "Untitled"\)/);
    expect(read("src/features/explorer/Explorer.tsx")).not.toMatch(/uniquePath\(dest, "Untitled"\)/);
    expect(read("src/features/explorer/explorerCommands.ts")).not.toMatch(/uniquePath\("", "Untitled"\)/);
  });

  it("has en/zh/zh-Hant labels for all five format choices", () => {
    const keys = [
      "settings.newNoteFormat",
      "settings.newNoteFormatDesc",
      "settings.newNoteFormatAdoc",
      "settings.newNoteFormatMd",
      "settings.newNoteFormatRst",
      "settings.newNoteFormatDjot",
      "settings.newNoteFormatTxt",
    ] as const;
    setLocale("en");
    expect(t("settings.newNoteFormat")).toBe("Default format for new notes");
    expect(t("settings.newNoteFormatAdoc")).toContain(".adoc");
    expect(t("settings.newNoteFormatAdoc")).toMatch(/default|recommended/i);
    for (const [, ext] of ALL_FORMATS) {
      const key = `settings.newNoteFormat${ext[0].toUpperCase()}${ext.slice(1)}`;
      expect(t(key as (typeof keys)[number])).toContain(`.${ext}`);
    }
    setLocale("zh");
    expect(t("settings.newNoteFormat")).toBe("新笔记默认格式");
    expect(t("settings.newNoteFormatAdoc")).toContain("默认");
    expect(t("settings.newNoteFormatAdoc")).toContain("推荐");
    expect(t("settings.newNoteFormatTxt")).toContain(".txt");
    for (const key of keys) {
      expect(zhHant[key], `zh-Hant ${key}`).toBeTruthy();
      expect(zhHant[key], `zh-Hant ${key}`).not.toBe(key);
    }
    expect(zhHant["settings.newNoteFormatAdoc"]).toContain("預設");
    expect(zhHant["settings.newNoteFormatAdoc"]).toContain("推薦");
    expect(zhHant["settings.newNoteFormatTxt"]).toContain(".txt");
    setLocale("system");
  });
});
