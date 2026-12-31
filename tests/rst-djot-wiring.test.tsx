// @vitest-environment jsdom
/**
 * Non-graph wiring for the optional reStructuredText / Djot formats:
 * new-note format choice and persistence, syntax guide tabs and examples,
 * bilingual digest dispatch, and standalone HTML export dispatch.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { buildBilingualReport, digestDocument, type DocInput } from "@core/audit/bilingualAlign";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import { setLocale, t, type I18nKey } from "@core/i18n";
import { zhHant } from "@core/i18n/dict.zhHant";
import {
  createNewNote,
  newNoteFormat,
  resolveNewNoteExtension,
  setNewNoteFormat,
} from "@core/newNote";
import { renderDjotToHtml } from "@core/parsers/djot";
import { renderRstToHtml } from "@core/parsers/rst";
import { PluginManager, type AppHandle } from "@core/plugins";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { noteTitle, renderActiveNote, type ExportDeps } from "@features/export/export";
import { registerExplorerCommands, type ExplorerApp } from "@features/explorer/explorerCommands";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";
import {
  ASCIIDOC_ENTRIES,
  DIFF_FORMAT_LABEL_KEY,
  DIFFERENCE_ROWS,
  DJOT_ENTRIES,
  RST_ENTRIES,
  SYNTAX_TABS,
  defaultSyntaxTab,
  entriesForTab,
  matchesDifferenceQuery,
} from "@features/syntaxGuide/syntaxGuideData";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FORMAT_KEY = "geode.newNoteFormat";
const doc = (path: string, content: string): DocInput => ({ path, content });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function renderSettings() {
  clearSettingsSection();
  requestSettingsSection("files-and-links");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const app = {
    plugins: (() => {
      const stub = {
        vault: { remove: vi.fn(async () => {}) },
        commands: { register: () => () => {} },
        events: { on: () => () => {} },
        metadata: {},
        workspace: {},
        documents: {},
      } as unknown as Omit<AppHandle, "ui">;
      const manager = new PluginManager(stub);
      manager.setBuiltinDefaults(builtinDefaultEnabledMap());
      return manager;
    })(),
    vault: { vaultName: "TestVault", getVaultPath: () => null },
    commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
    workspace: {
      closeModal: vi.fn(),
      state: new Store({ theme: "system", fontSize: 16 }),
      propertiesInDocument: new Store("visible"),
      setTheme: vi.fn(),
      setFontSize: vi.fn(),
      setPropertiesInDocument: vi.fn(),
    },
    obsidianLoadReport: new Store([]),
    obsidianCss: {
      state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
    },
  } as never;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
}

beforeEach(() => {
  localStorage.clear();
  setNewNoteFormat(".adoc");
  setLocale("en");
  vi.stubGlobal("confirm", vi.fn(() => true));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  clearSettingsSection();
  localStorage.clear();
});

describe("new-note format dispatch", () => {
  it("persists all five choices and resolves their extensions", async () => {
    for (const [format, ext] of [
      [".adoc", "adoc"],
      [".md", "md"],
      [".rst", "rst"],
      [".djot", "djot"],
      [".txt", "txt"],
    ] as const) {
      setNewNoteFormat(format);
      expect(newNoteFormat.get()).toBe(format);
      expect(resolveNewNoteExtension()).toBe(ext);
      expect(localStorage.getItem(FORMAT_KEY)).toBe(format);
      vi.resetModules();
      const reloaded = await import("@core/newNote");
      expect(reloaded.newNoteFormat.get()).toBe(format);
      expect(reloaded.resolveNewNoteExtension()).toBe(ext);
    }
  });

  it("falls back to .adoc for invalid persisted values including case variants", async () => {
    for (const invalid of [".RST", ".DJOT", "RST", "djot", ".rst ", ".ADOC", ".TXT", ""]) {
      localStorage.setItem(FORMAT_KEY, invalid);
      vi.resetModules();
      const reloaded = await import("@core/newNote");
      expect(reloaded.newNoteFormat.get(), invalid).toBe(".adoc");
      expect(reloaded.resolveNewNoteExtension(), invalid).toBe("adoc");
    }
  });

  it("creates .rst / .djot notes with collision increments and explorer command support", async () => {
    const vault = new Vault(new MemoryVaultAdapter({}), new EventBus());
    await vault.load();
    setNewNoteFormat(".rst");
    expect(await createNewNote(vault, "Spec", null)).toBe("Spec.rst");
    expect(await createNewNote(vault, "Spec", null)).toBe("Spec 1.rst");
    setNewNoteFormat(".djot");
    expect(await createNewNote(vault, "Spec", null)).toBe("Spec.djot");

    const commands = new CommandRegistry();
    const uniquePath = vi.fn(() => "Untitled.djot");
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
    await cmd!.callback();
    expect(uniquePath).toHaveBeenCalledWith("", "Untitled", "djot");
    expect(openFile).toHaveBeenCalledWith("Untitled.djot", { paneId: "pane-1" });
  });

  it("offers all five formats with .adoc first and coerces unknown select values", async () => {
    await renderSettings();
    const select = host!.querySelector('[data-testid="settings-newnote-format"]') as HTMLSelectElement;
    expect(select).not.toBeNull();
    expect(Array.from(select.options).map((o) => o.value)).toEqual([
      ".adoc", ".md", ".rst", ".djot", ".txt",
    ]);
    expect(select.options[0].textContent).toMatch(/default|recommended/i);
    expect(t("settings.newNoteFormatRst")).toContain(".rst");
    expect(t("settings.newNoteFormatDjot")).toContain(".djot");
    expect(t("settings.newNoteFormatTxt")).toContain(".txt");

    for (const value of [".rst", ".djot", ".txt", ".adoc", "bogus"]) {
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(newNoteFormat.get()).toBe(value === "bogus" ? ".adoc" : value);
      expect(localStorage.getItem(FORMAT_KEY)).toBe(value === "bogus" ? ".adoc" : value);
    }
  });
});

describe("syntax guide data and tab dispatch", () => {
  it("keeps AsciiDoc first and maps .rst / .djot to their own tabs", () => {
    expect(SYNTAX_TABS).toEqual(["asciidoc", "markdown", "rst", "djot", "differences"]);
    expect(defaultSyntaxTab(null)).toBe("asciidoc");
    expect(defaultSyntaxTab("notes/a.adoc")).toBe("asciidoc");
    expect(defaultSyntaxTab("notes/a.md")).toBe("markdown");
    expect(defaultSyntaxTab("notes/a.txt")).toBe("asciidoc");
    expect(defaultSyntaxTab("notes/a.rst")).toBe("rst");
    expect(defaultSyntaxTab("notes/A.RST")).toBe("rst");
    expect(defaultSyntaxTab("notes/a.djot")).toBe("djot");
    expect(defaultSyntaxTab("notes/A.DJOT")).toBe("djot");
    expect(entriesForTab("asciidoc")).toBe(ASCIIDOC_ENTRIES);
    expect(entriesForTab("rst")).toBe(RST_ENTRIES);
    expect(entriesForTab("djot")).toBe(DJOT_ENTRIES);
  });

  it("renders every RST example through the RST parser with the advertised constructs", () => {
    const byId = (id: string) => RST_ENTRIES.find((e) => e.id === id)!.syntax;
    expect(renderRstToHtml(byId("rst-headings"))).toMatch(/<h1[^>]*>Document Title<\/h1>/);
    expect(renderRstToHtml(byId("rst-headings"))).toMatch(/<h3[^>]*>Subsection<\/h3>/);
    const emphasis = renderRstToHtml(byId("rst-emphasis"));
    expect(emphasis).toContain("<strong>strong</strong>");
    expect(emphasis).toContain("<em>emphasis</em>");
    expect(emphasis).toContain("<code>inline literal</code>");
    expect(emphasis).toContain("rst-role-emphasis");
    const links = renderRstToHtml(byId("rst-links"), (target) => `vault:${target}`);
    expect(links).toContain('data-target="vault:guide.adoc"');
    expect(links).toContain('data-target="vault:index.rst"');
    expect(renderRstToHtml(byId("rst-code"))).toMatch(
      /<pre><code class="language-ts">\s*const answer = 42;<\/code><\/pre>/,
    );
    expect(renderRstToHtml(byId("rst-literal"))).toMatch(
      /<pre><code>\s*indented literal text\s+stays verbatim<\/code><\/pre>/,
    );
    expect(renderRstToHtml(byId("rst-directives"))).toContain("rst-directive-note");
    expect(renderRstToHtml(byId("rst-footnotes"))).toContain('<section class="footnotes">');
  });

  it("renders every Djot example through the Djot parser with the advertised constructs", () => {
    const byId = (id: string) => DJOT_ENTRIES.find((e) => e.id === id)!.syntax;
    expect(renderDjotToHtml(byId("djot-headings"))).toMatch(/<h3[^>]*>Subsection<\/h3>/);
    const emphasis = renderDjotToHtml(byId("djot-emphasis"));
    expect(emphasis).toContain("<strong>strong</strong>");
    expect(emphasis).toContain("<em>emphasis</em>");
    expect(emphasis).toContain("<code>inline code</code>");
    const links = renderDjotToHtml(byId("djot-links"));
    expect(links).toContain('<a href="guide.djot">Guide</a>');
    expect(links).toContain('<img src="assets/pic.png" alt="Alt">');
    const attrs = renderDjotToHtml(byId("djot-attributes"));
    expect(attrs).toMatch(/<p id="block-id" class="note"[^>]*>Paragraph<\/p>/);
    expect(attrs).toMatch(/<h1 id="custom" class="lead"[^>]*>Heading<\/h1>/);
    const code = renderDjotToHtml(byId("djot-code"));
    expect(code).toContain('<pre><code class="language-ts">const answer = 42;</code></pre>');
    expect(code).toContain('<pre><code class="language-js">console.log(answer);</code></pre>');
    const blocks = renderDjotToHtml(byId("djot-blocks"));
    expect(blocks).toContain("<blockquote");
    expect(blocks).toContain("<ul");
    expect(blocks).toContain("<ol");
    expect(renderDjotToHtml(byId("djot-footnotes"))).toContain('<section class="footnotes">');
  });

  it("has en/zh/zh-Hant keys for all tabs, examples and comparison rows", () => {
    const keys: I18nKey[] = [
      "syntaxGuide.tabRst", "syntaxGuide.tabDjot", "syntaxGuide.formatHint",
      "syntaxGuide.diffColLeft", "syntaxGuide.diffColRight",
      "syntaxGuide.diffColRst", "syntaxGuide.diffColDjot",
      ...RST_ENTRIES.flatMap((e) => [e.titleKey, e.descKey]),
      ...DJOT_ENTRIES.flatMap((e) => [e.titleKey, e.descKey]),
      ...DIFFERENCE_ROWS.flatMap((r) => [
        r.topicKey, DIFF_FORMAT_LABEL_KEY[r.leftFormat], DIFF_FORMAT_LABEL_KEY[r.rightFormat], r.noteKey,
      ]),
    ];
    for (const key of keys) {
      expect(t(key), `en ${key}`).not.toBe(key);
      expect(zhHant[key], `zh-Hant ${key}`).toBeTruthy();
      expect(zhHant[key], `zh-Hant ${key}`).not.toBe(key);
    }
    setLocale("zh");
    for (const key of keys) expect(t(key), `zh ${key}`).not.toBe(key);
    setLocale("en");

    expect(DIFFERENCE_ROWS.map((r) => r.id)).toContain("diff-rst-heading");
    expect(DIFFERENCE_ROWS.map((r) => r.id)).toContain("diff-djot-heading");
    // Existing AsciiDoc/Markdown filter behaviour is unchanged.
    expect(DIFFERENCE_ROWS.filter((r) => matchesDifferenceQuery(r, "include", t)).map((r) => r.id))
      .toEqual(["diff-include"]);
    for (const row of DIFFERENCE_ROWS.filter((r) => r.id.startsWith("diff-rst-"))) {
      expect(renderRstToHtml(row.rightSyntax).length).toBeGreaterThan(0);
    }
    for (const row of DIFFERENCE_ROWS.filter((r) => r.id.startsWith("diff-djot-"))) {
      expect(renderDjotToHtml(row.rightSyntax).length).toBeGreaterThan(0);
    }
  });
});

describe("bilingual digest and export dispatch", () => {
  it("uses RST / Djot heading parsers without treating their text as frontmatter", () => {
    const rst = digestDocument(doc("guide.rst", "Guide\n=====\n\nSection\n-------\n\nBody.\n"));
    expect(rst.ext).toBe("rst");
    expect(rst.headings.map((h) => [h.level, h.text])).toEqual([[1, "Guide"], [2, "Section"]]);
    expect(rst.lang).toBeNull();
    expect(rst.revnumber).toBeNull();
    expect(rst.revSource).toBeNull();

    const djot = digestDocument(doc("guide.djot", "= Guide\n\n== Section\n\nBody.\n"));
    expect(djot.ext).toBe("djot");
    expect(djot.headings.map((h) => [h.level, h.text])).toEqual([[1, "Guide"], [2, "Section"]]);
    expect(djot.lang).toBeNull();
    expect(djot.revnumber).toBeNull();

    const pseudoFm = digestDocument(doc("meta.djot", "---\nlang: en\nrevnumber: 1.0\n---\n\n= Guide\n"));
    expect(pseudoFm.lang).toBeNull();
    expect(pseudoFm.revnumber).toBeNull();

    const report = buildBilingualReport([
      doc("guide.rst", "Guide\n=====\n\nSection\n-------\n"),
      doc("guide-en.rst", "Guide\n=====\n\nSection\n-------\n"),
    ]);
    expect(report.pairs).toHaveLength(1);
    expect(report.pairs[0].base.ext).toBe("rst");
    expect(report.pairs[0].headingSummary.status).toBe("match");
  });

  it("exports .rst / .djot via their shared renderers and neutralizes in-app links", async () => {
    const rstSource = "===============\nDocument Title\n===============\n\nA `link <target.rst>`_ and **bold**.";
    const rstApp = {
      workspace: { getActiveFile: () => "notes/guide.rst" },
      documents: { get: () => null },
      vault: { read: async () => rstSource },
      metadata: { resolveMarkdownLink: (target: string) => `notes/${target}` },
    } as unknown as ExportDeps;
    const rstNote = await renderActiveNote(rstApp);
    expect(rstNote?.title).toBe("guide");
    expect(rstNote?.bodyHtml).toMatch(/<h1[^>]*>Document Title<\/h1>/);
    expect(rstNote?.bodyHtml).not.toContain("<hr>");
    expect(rstNote?.bodyHtml).toContain("<strong>bold</strong>");
    const rstDom = document.createElement("div");
    rstDom.innerHTML = rstNote?.bodyHtml ?? "";
    const rstAnchor = rstDom.querySelector("a.internal-link");
    expect(rstAnchor?.textContent).toBe("link");
    expect(rstAnchor?.getAttribute("data-target")).toBeNull();
    expect(rstAnchor?.getAttribute("href")).toBe("#");
    expect(rstAnchor?.classList.contains("geode-export-inert")).toBe(true);

    const djotSource = "= Title\n\n*Strong* and [Guide](target.djot)";
    const djotApp = {
      workspace: { getActiveFile: () => "notes/guide.djot" },
      documents: { get: () => ({ getText: () => djotSource }) },
      vault: { read: async () => "" },
      metadata: { resolveMarkdownLink: (target: string) => `notes/${target}` },
    } as unknown as ExportDeps;
    const djotNote = await renderActiveNote(djotApp);
    expect(djotNote?.title).toBe("guide");
    expect(djotNote?.bodyHtml).toMatch(/<h1[^>]*>Title<\/h1>/);
    expect(djotNote?.bodyHtml).toContain("<strong>Strong</strong>");
    const djotDom = document.createElement("div");
    djotDom.innerHTML = djotNote?.bodyHtml ?? "";
    expect(djotDom.querySelector("a.internal-link")?.getAttribute("data-target")).toBeNull();
    expect(noteTitle("notes/guide.rst")).toBe("guide");
    expect(noteTitle("notes/guide.djot")).toBe("guide");
  });
});
