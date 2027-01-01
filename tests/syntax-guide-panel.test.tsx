// @vitest-environment jsdom
/**
 * Issue #265 — built-in AsciiDoc / Markdown syntax reference panel (read-only).
 * Covers: default tab by active file extension, manual tab switching, keyword
 * filtering, difference table + tri-state callout, example copy + fallback hint,
 * en/zh completeness, and opt-in panel / plugin toggle wiring.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "@core/store";
import { setLocale, t, type I18nKey } from "@core/i18n";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import type { WorkspaceState } from "@core/types";
import {
  resolveRightPanel,
  isPluginOwnedRightPanel,
  RIGHT_PANEL_FALLBACK_ORDER,
} from "@app/rightPanelRegistry";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { syntaxGuidePlugin } from "../src/plugins/syntax-guide";
import * as dictSyntaxGuide from "../src/core/i18n/dict.syntaxGuide";
import {
  ASCIIDOC_ENTRIES,
  DIFF_FORMATS,
  DIFFERENCE_ROWS,
  DJOT_ENTRIES,
  MARKDOWN_ENTRIES,
  RST_ENTRIES,
  defaultSyntaxTab,
  diffRowsForPair,
  matchesDifferenceQuery,
  matchesSyntaxQuery,
} from "../src/features/syntaxGuide/syntaxGuideData";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
import { SyntaxGuidePanel } from "../src/features/syntaxGuide/SyntaxGuidePanel";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function wsState(filePath: string | null): WorkspaceState {
  return {
    root: {
      kind: "leaf",
      id: "leaf-1",
      tabs: filePath
        ? [{ id: "tab-1", viewType: "markdown", filePath, mode: "live", title: "Note" }]
        : [],
      activeTabId: filePath ? "tab-1" : null,
    },
    activePaneId: "leaf-1",
    leftPanel: "explorer",
    rightPanel: "backlinks",
    leftSidebarOpen: true,
    rightSidebarOpen: true,
    leftWidth: 270,
    rightWidth: 290,
    modal: null,
    theme: "system",
    fontSize: 16,
  };
}

function mountApp(initialPath: string | null) {
  const ws = new Store<WorkspaceState>(wsState(initialPath));
  const lastActiveFile = new Store<string | null>(initialPath);
  mock.app = { workspace: { state: ws, lastActiveFile, setRightPanel: vi.fn() } };
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  return {
    host,
    ws,
    lastActiveFile,
    async render() {
      await act(async () => {
        root.render(<SyntaxGuidePanel />);
      });
    },
    async setPath(path: string | null) {
      await act(async () => {
        ws.set(wsState(path));
        lastActiveFile.set(path);
      });
    },
    async click(testid: string) {
      const el = host.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null;
      if (!el) throw new Error(`missing ${testid}`);
      await act(async () => {
        el.click();
      });
    },
    async type(testid: string, value: string) {
      const el = host.querySelector(`[data-testid="${testid}"]`) as HTMLInputElement | null;
      if (!el) throw new Error(`missing ${testid}`);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
    async select(testid: string, value: string) {
      const el = host.querySelector(`[data-testid="${testid}"]`) as HTMLSelectElement | null;
      if (!el) throw new Error(`missing ${testid}`);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        setter?.call(el, value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function diffRowIds(h: { host: HTMLElement }): string[] {
  return [...h.host.querySelectorAll('[data-testid="syntax-guide-diff-row"]')].map(
    (el) => el.getAttribute("data-row-id") ?? "",
  );
}

function diffHeaders(h: { host: HTMLElement }): [string, string] {
  const cells = h.host.querySelectorAll('[data-testid="syntax-guide-diff-row"] td');
  return [
    cells[0]?.querySelector("pre")?.textContent ?? "",
    cells[1]?.querySelector("pre")?.textContent ?? "",
  ];
}

const adocVsMarkdownIds = () =>
  DIFFERENCE_ROWS.filter((row) => row.leftFormat === "asciidoc" && row.rightFormat === "markdown").map(
    (row) => row.id,
  );

beforeEach(() => {
  setLocale("en");
  vi.unstubAllGlobals();
});

describe("default tab follows active file extension", () => {
  it("resolves extensions with AsciiDoc-first fallback", () => {
    expect(defaultSyntaxTab("notes/intro.adoc")).toBe("asciidoc");
    expect(defaultSyntaxTab("notes/intro.asciidoc")).toBe("asciidoc");
    expect(defaultSyntaxTab("notes/intro.ASC")).toBe("asciidoc");
    expect(defaultSyntaxTab("notes/guide.md")).toBe("markdown");
    expect(defaultSyntaxTab("notes/guide.MARKDOWN")).toBe("markdown");
    expect(defaultSyntaxTab("notes/notes.txt")).toBe("asciidoc");
    expect(defaultSyntaxTab(null)).toBe("asciidoc");
  });

  it("opens AsciiDoc by default for .adoc and Markdown for .md", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-asciidoc"]')?.getAttribute("aria-selected")).toBe("true");
      expect(h.host.querySelectorAll('[data-testid="syntax-guide-entry"]').length).toBe(ASCIIDOC_ENTRIES.length);

      await h.setPath("notes/guide.md");
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-markdown"]')?.getAttribute("aria-selected")).toBe("true");
      expect(h.host.querySelectorAll('[data-testid="syntax-guide-entry"]').length).toBe(MARKDOWN_ENTRIES.length);

      await h.setPath(null);
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-asciidoc"]')?.getAttribute("aria-selected")).toBe("true");
    } finally {
      await h.unmount();
    }
  });

  it("opens RST / Djot tabs automatically and shows their comparison rows", async () => {
    const h = mountApp("notes/guide.rst");
    try {
      await h.render();
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-rst"]')?.getAttribute("aria-selected")).toBe("true");
      expect(h.host.querySelectorAll('[data-testid="syntax-guide-entry"]').length).toBe(RST_ENTRIES.length);

      await h.setPath("notes/guide.djot");
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-djot"]')?.getAttribute("aria-selected")).toBe("true");
      expect(h.host.querySelectorAll('[data-testid="syntax-guide-entry"]').length).toBe(DJOT_ENTRIES.length);

      await h.click("syntax-guide-tab-differences");
      expect(diffRowIds(h)).toEqual(adocVsMarkdownIds());
      await h.select("syntax-guide-diff-right", "rst");
      expect(diffRowIds(h)).toContain("diff-rst-heading");
      await h.select("syntax-guide-diff-right", "djot");
      expect(diffRowIds(h)).toContain("diff-djot-heading");
    } finally {
      await h.unmount();
    }
  });

  it("allows manual tab switching and resets the override when the format changes", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-tab-differences");
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-differences"]')?.getAttribute("aria-selected")).toBe("true");
      expect(h.host.querySelector('[data-testid="syntax-guide-diff-table"]')).not.toBeNull();

      // same format: manual choice survives
      await h.setPath("notes/other.adoc");
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-differences"]')?.getAttribute("aria-selected")).toBe("true");

      // different format: default tab takes over again
      await h.setPath("notes/guide.md");
      expect(h.host.querySelector('[data-testid="syntax-guide-tab-markdown"]')?.getAttribute("aria-selected")).toBe("true");
    } finally {
      await h.unmount();
    }
  });
});

describe("keyword filter, difference table and copy", () => {
  it("filters syntax entries case-insensitively and reports no matches", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.type("syntax-guide-filter", "XREF");
      const ids = [...h.host.querySelectorAll('[data-testid="syntax-guide-entry"]')].map(
        (el) => el.getAttribute("data-entry-id"),
      );
      expect(ids).toContain("adoc-xref");
      expect(ids.length).toBeLessThan(ASCIIDOC_ENTRIES.length);

      await h.type("syntax-guide-filter", "zzzz-no-such-syntax");
      expect(h.host.querySelector('[data-testid="syntax-guide-empty"]')).not.toBeNull();
      expect(h.host.querySelectorAll('[data-testid="syntax-guide-entry"]')).toHaveLength(0);
    } finally {
      await h.unmount();
    }
  });

  it("filters the difference table and always shows the .adoc tri-state callout", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-tab-differences");
      expect(diffRowIds(h)).toEqual(adocVsMarkdownIds());
      const triState = h.host.querySelector('[data-testid="syntax-guide-tristate"]');
      expect(triState?.textContent).toContain("valid / broken / unresolved");

      await h.type("syntax-guide-filter", "include");
      expect(diffRowIds(h)).toEqual(["diff-include"]);
      expect(h.host.querySelector('[data-testid="syntax-guide-tristate"]')).not.toBeNull();
    } finally {
      await h.unmount();
    }
  });

  it("copies the example via clipboard and degrades with a hint when unavailable", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-copy");
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0][0]).toBe(ASCIIDOC_ENTRIES[0].syntax);
      expect(h.host.querySelector('[data-testid="syntax-guide-copy-notice"]')?.textContent).toBe(
        t("syntaxGuide.copied"),
      );

      writeText.mockRejectedValueOnce(new Error("denied"));
      await h.click("syntax-guide-copy");
      expect(h.host.querySelector('[data-testid="syntax-guide-copy-notice"]')?.textContent).toBe(
        t("syntaxGuide.copyFailed"),
      );

      vi.stubGlobal("navigator", {});
      await h.click("syntax-guide-copy");
      expect(h.host.querySelector('[data-testid="syntax-guide-copy-notice"]')?.textContent).toBe(
        t("syntaxGuide.copyFailed"),
      );
    } finally {
      await h.unmount();
    }
  });

  it("matches localized text in both en and zh", async () => {
    expect(Object.keys(dictSyntaxGuide.en).sort()).toEqual(Object.keys(dictSyntaxGuide.zh).sort());
    for (const key of Object.keys(dictSyntaxGuide.en) as I18nKey[]) {
      expect(t(key)).not.toBe(key);
    }

    setLocale("zh");
    expect(matchesSyntaxQuery(ASCIIDOC_ENTRIES[0], "文档头", t)).toBe(true);
    expect(t("syntaxGuide.diffColNote")).toBe("易错点");
    expect(matchesDifferenceQuery(DIFFERENCE_ROWS[0], "标题", t)).toBe(true);
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      expect(h.host.querySelector('[data-testid="syntax-guide-panel"]')?.textContent).toContain("语法速查");
      await h.type("syntax-guide-filter", "脚注");
      const ids = [...h.host.querySelectorAll('[data-testid="syntax-guide-entry"]')].map(
        (el) => el.getAttribute("data-entry-id"),
      );
      expect(ids).toEqual(["adoc-footnote"]);
    } finally {
      await h.unmount();
    }
  });
});

describe("difference format pair selection (issue #374)", () => {
  it("exposes four format options per selector and filters rows by the chosen (A, B) pair", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-tab-differences");
      const left = h.host.querySelector('[data-testid="syntax-guide-diff-left"]') as HTMLSelectElement | null;
      const right = h.host.querySelector('[data-testid="syntax-guide-diff-right"]') as HTMLSelectElement | null;
      expect(left).not.toBeNull();
      expect(right).not.toBeNull();
      expect(left!.options).toHaveLength(DIFF_FORMATS.length);
      expect([...left!.options].map((o) => o.value)).toEqual([...DIFF_FORMATS]);
      expect([...left!.options].map((o) => o.textContent)).toEqual([
        t("syntaxGuide.diffColAsciiDoc"),
        t("syntaxGuide.diffColMarkdown"),
        t("syntaxGuide.diffColRst"),
        t("syntaxGuide.diffColDjot"),
      ]);
      expect(left!.getAttribute("aria-label")).toBe(t("syntaxGuide.diffColLeft"));
      expect(right!.getAttribute("aria-label")).toBe(t("syntaxGuide.diffColRight"));
      // Default pair has content: AsciiDoc vs Markdown.
      expect(left!.value).toBe("asciidoc");
      expect(right!.value).toBe("markdown");
      expect(diffRowIds(h)).toEqual(adocVsMarkdownIds());

      await h.select("syntax-guide-diff-right", "rst");
      expect(diffRowIds(h)).toEqual(["diff-rst-heading", "diff-rst-link", "diff-rst-code"]);

      await h.select("syntax-guide-diff-right", "djot");
      expect(diffRowIds(h)).toEqual(["diff-djot-heading", "diff-djot-attr", "diff-djot-link"]);

      await h.select("syntax-guide-diff-left", "rst");
      await h.select("syntax-guide-diff-right", "asciidoc");
      expect(diffRowIds(h)).toEqual(["diff-rst-heading", "diff-rst-link", "diff-rst-code"]);
    } finally {
      await h.unmount();
    }
  });

  it("swaps A/B and reverses the compared columns", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-tab-differences");
      expect(diffHeaders(h)).toEqual(["= Document Title\n== Section", "# Document Title\n## Section"]);

      await h.click("syntax-guide-diff-swap");
      const left = h.host.querySelector('[data-testid="syntax-guide-diff-left"]') as HTMLSelectElement;
      const right = h.host.querySelector('[data-testid="syntax-guide-diff-right"]') as HTMLSelectElement;
      expect(left.value).toBe("markdown");
      expect(right.value).toBe("asciidoc");
      expect(diffRowIds(h)).toEqual(adocVsMarkdownIds());
      expect(diffHeaders(h)).toEqual(["# Document Title\n## Section", "= Document Title\n== Section"]);
      const firstCells = h.host.querySelectorAll('[data-testid="syntax-guide-diff-row"] td');
      expect(firstCells[0]?.textContent).toContain(t("syntaxGuide.diffColMarkdown"));
      expect(firstCells[1]?.textContent).toContain(t("syntaxGuide.diffColAsciiDoc"));

      // Swap works for non-default pairs too: AsciiDoc vs RST -> RST vs AsciiDoc.
      await h.select("syntax-guide-diff-left", "asciidoc");
      await h.select("syntax-guide-diff-right", "rst");
      await h.click("syntax-guide-diff-swap");
      expect(left.value).toBe("rst");
      expect(right.value).toBe("asciidoc");
      expect(diffRowIds(h)).toEqual(["diff-rst-heading", "diff-rst-link", "diff-rst-code"]);
      const rstHeaders = diffHeaders(h);
      expect(rstHeaders[0]).toContain("Document Title");
      expect(rstHeaders[0]).toContain("===============");
    } finally {
      await h.unmount();
    }
  });

  it("shows a dedicated empty state when the selected pair has no rows", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-tab-differences");
      await h.select("syntax-guide-diff-left", "markdown");
      await h.select("syntax-guide-diff-right", "rst");
      expect(diffRowIds(h)).toEqual([]);
      expect(h.host.querySelector('[data-testid="syntax-guide-diff-table"]')).toBeNull();
      expect(h.host.querySelector('[data-testid="syntax-guide-tristate"]')).toBeNull();
      const empty = h.host.querySelector('[data-testid="syntax-guide-diff-empty"]');
      expect(empty?.textContent).toBe(t("syntaxGuide.diffPairEmpty"));
      expect(h.host.querySelector('[data-testid="syntax-guide-empty"]')).toBeNull();
      // Controls stay available so the user can pick another pair.
      expect(h.host.querySelector('[data-testid="syntax-guide-diff-left"]')).not.toBeNull();

      // Reversed pair with existing rows restores the table.
      await h.select("syntax-guide-diff-left", "djot");
      await h.select("syntax-guide-diff-right", "asciidoc");
      expect(h.host.querySelector('[data-testid="syntax-guide-diff-empty"]')).toBeNull();
      expect(diffRowIds(h)).toEqual(["diff-djot-heading", "diff-djot-attr", "diff-djot-link"]);
      expect(h.host.querySelector('[data-testid="syntax-guide-diff-table"]')).not.toBeNull();
    } finally {
      await h.unmount();
    }
  });

  it("stacks the keyword filter with the selected format pair", async () => {
    const h = mountApp("notes/index.adoc");
    try {
      await h.render();
      await h.click("syntax-guide-tab-differences");
      await h.type("syntax-guide-filter", "include");
      expect(diffRowIds(h)).toEqual(["diff-include"]);

      // Same query on an AsciiDoc vs RST pair: rows exist but none match the keyword.
      await h.select("syntax-guide-diff-right", "rst");
      expect(diffRowIds(h)).toEqual([]);
      expect(h.host.querySelector('[data-testid="syntax-guide-empty"]')).not.toBeNull();
      expect(h.host.querySelector('[data-testid="syntax-guide-diff-empty"]')).toBeNull();

      await h.type("syntax-guide-filter", "code");
      expect(diffRowIds(h)).toEqual(["diff-rst-code"]);

      await h.type("syntax-guide-filter", "");
      expect(diffRowIds(h)).toEqual(["diff-rst-heading", "diff-rst-link", "diff-rst-code"]);
    } finally {
      await h.unmount();
    }
  });

  it("supports the pair helper and ships localized labels for all three languages", () => {
    expect(DIFFERENCE_ROWS.every((row) => DIFF_FORMATS.includes(row.leftFormat))).toBe(true);
    expect(DIFFERENCE_ROWS.every((row) => DIFF_FORMATS.includes(row.rightFormat))).toBe(true);
    expect(diffRowsForPair("asciidoc", "markdown").map((row) => row.id)).toEqual(adocVsMarkdownIds());
    expect(diffRowsForPair("asciidoc", "rst").map((row) => row.id)).toEqual([
      "diff-rst-heading",
      "diff-rst-link",
      "diff-rst-code",
    ]);
    const reversed = diffRowsForPair("markdown", "asciidoc");
    expect(reversed.map((row) => row.id)).toEqual(adocVsMarkdownIds());
    expect(reversed[0]?.leftFormat).toBe("markdown");
    expect(reversed[0]?.rightFormat).toBe("asciidoc");
    expect(reversed[0]?.leftSyntax).toBe("# Document Title\n## Section");
    expect(reversed[0]?.rightSyntax).toBe("= Document Title\n== Section");
    expect(diffRowsForPair("markdown", "rst")).toEqual([]);
    expect(diffRowsForPair("rst", "djot")).toEqual([]);
    expect(diffRowsForPair("asciidoc", "asciidoc")).toEqual([]);

    expect(t("syntaxGuide.diffSwap")).toBe("Swap A/B");
    expect(t("syntaxGuide.diffPairEmpty")).toBe("No comparison rows for this format pair yet.");
    setLocale("zh");
    expect(t("syntaxGuide.diffSwap")).toBe("互换 A/B");
    expect(t("syntaxGuide.diffPairEmpty")).toBe("该格式组合暂无对照行");
    setLocale("en");
  });
});

describe("opt-in panel and builtin plugin toggle (issue #265 decisions 1 & 2)", () => {
  const ID = "syntax-guide";
  const enabled = [
    "backlinks", "outgoing-links", "outline", "tags", "footnotes",
    "properties", "ai", ID,
  ];
  const isEnabled = (id: string) => enabled.includes(id);

  it("registers the builtin plugin and its settings row, default-enabled but panel opt-in", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === ID);
    expect(row?.pluginId).toBe(ID);
    expect(row?.defaultEnabled).toBe(true);
    expect(builtinDefaultEnabledMap()[ID]).toBe(true);
    expect(t(row!.nameKey)).not.toBe(row!.nameKey);
    expect(t(row!.descKey)).not.toBe(row!.descKey);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(syntaxGuidePlugin)).not.toBe(ID);
    expect(getPluginDescription(syntaxGuidePlugin)).not.toBe(ID);
  });

  it("is registered in all three rightPanelRegistry tables, last in fallback order", () => {
    expect(isPluginOwnedRightPanel(ID)).toBe(true);
    expect(RIGHT_PANEL_FALLBACK_ORDER.at(-1)).toBe(ID);
    // default startup state resolves to backlinks, never auto-opens syntax-guide
    expect(resolveRightPanel("backlinks", [], isEnabled)).toBe("backlinks");
    expect(resolveRightPanel(ID, [], isEnabled)).toBe(ID);
    expect(resolveRightPanel(ID, [], (id) => id !== ID)).toBe("backlinks");
  });

  it("registers and unregisters app:show-syntax-guide with the plugin toggle", async () => {
    const commands = new CommandRegistry();
    const workspace = { setRightPanel: vi.fn() };
    const app = {
      vault: {},
      metadata: {},
      events: { on: () => () => {} },
      workspace,
      documents: {},
      commands,
    } as unknown as Omit<AppHandle, "ui">;
    const manager = new PluginManager(app);
    manager.setBuiltinDefaults(builtinDefaultEnabledMap());

    await manager.register(syntaxGuidePlugin, "builtin", { enabled: false });
    expect(commands.list().some((c) => c.id === "app:show-syntax-guide")).toBe(false);

    await manager.enable(ID);
    const cmd = commands.list().find((c) => c.id === "app:show-syntax-guide");
    expect(cmd).toBeDefined();
    cmd?.callback();
    expect(workspace.setRightPanel).toHaveBeenCalledWith(ID);

    manager.disable(ID);
    expect(commands.list().some((c) => c.id === "app:show-syntax-guide")).toBe(false);
    await manager.enable(ID);
    expect(commands.list().filter((c) => c.id === "app:show-syntax-guide")).toHaveLength(1);
  });

  it("App.tsx gates the ribbon, tab and body on availability", () => {
    const app = read("../src/app/App.tsx");
    const ribbon = read("../src/app/Ribbon.tsx");
    expect(ribbon).toContain('testid="ribbon-syntax-guide"');
    expect(ribbon).toMatch(/rightPanelAvailable\("syntax-guide"\)[\s\S]*?testid="ribbon-syntax-guide"/);
    expect(app).toMatch(/rightPanelAvailable\("syntax-guide"\)[\s\S]*?data-testid="right-tab-syntax-guide"/);
    expect(app).toMatch(/effectiveRight === "syntax-guide"[\s\S]*?<SyntaxGuidePanel \/>/);
  });
});
