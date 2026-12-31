// @vitest-environment jsdom
/**
 * Issue #379 — AsciiDoc `:attr:` document header as panel properties + audit.
 *
 * Covers:
 * - header-only attribute parsing (`:title:`, `:revnumber:`, `:description:`);
 * - byte-level single-splice set / rename / remove preserving conditionals,
 *   unset directives, comments and the rest of the document;
 * - independent off switches `adocAttributeHeaderAsProperties` and
 *   `auditRequiredAttributesForAdoc` (both default true);
 * - `frontmatter-missing` on 647 pure `.adoc` notes with `:title:` produces no
 *   false positives, while YAML `.md` keeps its exact prior behaviour;
 * - settings registration + three-language i18n parity for new rows.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { SettingsModal } from "@features/settings/SettingsModal";
import {
  adocAttributeHeaderAsProperties,
  parseAdocProperties,
  setAdocAttributeHeaderAsProperties,
} from "@core/adocProperties";
import {
  buildClearProperties,
  buildRemoveProperty,
  buildRenameProperty,
  buildSetProperty,
  parseProperties,
} from "@core/properties";
import { auditNote, auditVault, type AuditNoteInput } from "@core/audit/docAudit";
import { getAuditConfig, updateAuditConfig } from "@core/auditSettings";
import { EventBus } from "@core/events";
import { MetadataIndex, parseDocument } from "@core/metadata";
import { isIndexable } from "@core/parsers/indexable";
import type { Vault } from "@core/vault";
import { SETTING_ROW_INDEX } from "@features/settings/settingsSearch";
import * as dictViews from "@core/i18n/dict.views";
import { zhHant } from "@core/i18n/dict.zhHant";

const ADOC = [
  "= Guide",
  ":title: My Guide",
  ":revnumber: 1.2",
  "ifdef::draft[]",
  ":description: Draft description",
  "endif::[]",
  ":draft!:",
  "",
  "Intro paragraph.",
  "",
  "ifdef::draft[]",
  ":body-attr: body only",
  "endif::[]",
].join("\n");

function apply(content: string, edit: { from: number; to: number; insert: string }): string {
  return content.slice(0, edit.from) + edit.insert + content.slice(edit.to);
}

function adocNote(path: string, content: string): AuditNoteInput {
  return { path, content, meta: parseDocument(path, content) };
}

beforeEach(() => {
  localStorage.clear();
  setAdocAttributeHeaderAsProperties(true);
  updateAuditConfig({ auditRequiredAttributesForAdoc: true });
});

afterEach(() => {
  setAdocAttributeHeaderAsProperties(true);
  updateAuditConfig({ auditRequiredAttributesForAdoc: true });
  localStorage.clear();
});

describe("issue #379 — adoc header parsing", () => {
  it("exposes header :attr: lines in document order and excludes body attributes", () => {
    const parsed = parseProperties(ADOC, "guide.adoc");
    expect(parsed).not.toBeNull();
    const visible = parsed!.entries.filter((e) => !e.opaque);
    expect(visible.map((e) => [e.key, e.value])).toEqual([
      ["title", "My Guide"],
      ["revnumber", "1.2"],
      ["description", "Draft description"],
    ]);
    // conditional directives and unset lines are preserved verbatim as opaque rows
    expect(parsed!.entries.some((e) => e.opaque && e.raw === "ifdef::draft[]\n")).toBe(true);
    expect(parsed!.entries.some((e) => e.opaque && e.raw === "endif::[]\n")).toBe(true);
    expect(parsed!.entries.some((e) => e.opaque && e.raw === ":draft!:\n")).toBe(true);
    expect(visible.some((e) => e.key === "body-attr")).toBe(false);
  });

  it("keeps exact line offsets and CRLF endings for single-line splices", () => {
    const crlf = ":title: A\r\n:revnumber: 1\r\nBody\r\n";
    const parsed = parseAdocProperties(crlf);
    expect(parsed!.entries.map((e) => [e.key, e.value, crlf.slice(e.from, e.to)])).toEqual([
      ["title", "A", ":title: A\r\n"],
      ["revnumber", "1", ":revnumber: 1\r\n"],
    ]);
  });

  it("ignores an empty-value attribute without inventing a body", () => {
    const parsed = parseProperties(":title:\n\nBody\n", "a.adoc");
    expect(parsed!.entries.map((e) => [e.key, e.value])).toEqual([["title", null]]);
  });
});

describe("issue #379 — single-splice adoc attribute edits", () => {
  it("sets an existing attribute by replacing only that one line", () => {
    const edit = buildSetProperty(ADOC, "revnumber", "2.0", "guide.adoc");
    expect(edit).not.toBeNull();
    expect(ADOC.slice(edit!.from, edit!.to)).toBe(":revnumber: 1.2\n");
    const after = apply(ADOC, edit!);
    expect(after).toBe(ADOC.replace(":revnumber: 1.2\n", ":revnumber: 2.0\n"));
    expect(parseProperties(after, "guide.adoc")!.entries.find((e) => e.key === "revnumber")?.value)
      .toBe("2.0");
  });

  it("adds a new attribute at the header end without touching conditionals or body", () => {
    const edit = buildSetProperty(ADOC, "description2", "new value", "guide.adoc");
    expect(edit).not.toBeNull();
    expect(edit!.from).toBe(edit!.to);
    const after = apply(ADOC, edit!);
    expect(after).toBe(ADOC.replace("\n\nIntro paragraph.", "\n:description2: new value\n\nIntro paragraph."));
    expect(parseProperties(after, "guide.adoc")!.entries.some((e) => e.key === "description2")).toBe(true);
  });

  it("renames only the key bytes, preserving the value and CRLF", () => {
    const crlf = ":Title: Some value\r\nBody\r\n";
    const edit = buildRenameProperty(crlf, "title", "doctitle", "a.adoc");
    expect(edit).not.toBeNull();
    expect(crlf.slice(edit!.from, edit!.to)).toBe("Title");
    expect(apply(crlf, edit!)).toBe(":doctitle: Some value\r\nBody\r\n");
  });

  it("removes only one line, never the whole header or a conditional block", () => {
    const edit = buildRemoveProperty(ADOC, "description", "guide.adoc");
    expect(edit).not.toBeNull();
    expect(ADOC.slice(edit!.from, edit!.to)).toBe(":description: Draft description\n");
    expect(apply(edit ? ADOC : "", edit!)).toBe(
      ADOC.replace(":description: Draft description\n", ""),
    );
  });

  it("clears header attributes while leaving title/comments/conditionals intact", () => {
    const edit = buildClearProperties(ADOC, "guide.adoc");
    expect(edit).not.toBeNull();
    const after = apply(ADOC, edit!);
    expect(after).toContain("= Guide");
    expect(after).toContain("ifdef::draft[]");
    expect(after).toContain(":draft!:");
    expect(after).toContain("Intro paragraph.");
    expect(parseProperties(after, "guide.adoc")!.entries.every((e) => e.opaque)).toBe(true);
  });

  it("is disabled independently by adocAttributeHeaderAsProperties", () => {
    setAdocAttributeHeaderAsProperties(false);
    expect(parseProperties(ADOC, "guide.adoc")).toBeNull();
    expect(buildSetProperty(ADOC, "title", "Other", "guide.adoc")).toEqual({
      from: 0,
      to: 0,
      insert: "---\ntitle: Other\n---\n",
    });
    expect(adocAttributeHeaderAsProperties.get()).toBe(false);
  });

  it("leaves the YAML .md path untouched", () => {
    const md = "---\ntitle: MD\n---\n\n# Body\n";
    expect(parseProperties(md, "note.md")!.entries.map((e) => [e.key, e.value])).toEqual([
      ["title", "MD"],
    ]);
    expect(buildSetProperty(md, "title", "New", "note.md")).not.toBeNull();
  });
});

describe("issue #379 — doc audit frontmatter-missing on .adoc", () => {
  it("produces zero frontmatter-missing false positives on 647 pure adoc notes", () => {
    const notes: AuditNoteInput[] = Array.from({ length: 647 }, (_, i) =>
      adocNote(`docs/note-${i}.adoc`, `= Note ${i}\n:title: Note ${i}\n:revnumber: 1\n\nBody.\n`),
    );
    const report = auditVault(notes, { resolveLink: () => null });
    expect(report.byCategory["frontmatter-missing"]).toBe(0);
  });

  it("still flags a missing :title: on an adoc note when enabled", () => {
    const note = adocNote("docs/plain.adoc", "= Plain\n\nBody.\n");
    const issues = auditNote(note, { resolveLink: () => null })
      .filter((i) => i.category === "frontmatter-missing");
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain("title");
  });

  it("can be switched off with auditRequiredAttributesForAdoc", () => {
    const note = adocNote("docs/plain.adoc", "= Plain\n\nBody.\n");
    expect(getAuditConfig().auditRequiredAttributesForAdoc).toBe(true);
    updateAuditConfig({ auditRequiredAttributesForAdoc: false });
    // runner injects the shared stored config into the pure engine
    const issues = auditNote(note, { resolveLink: () => null, config: getAuditConfig() })
      .filter((i) => i.category === "frontmatter-missing");
    expect(issues).toEqual([]);
  });

  it("keeps YAML .md frontmatter checks unchanged", () => {
    const missing = adocNote("a.md", "# Title\n\nBody.\n");
    const present = adocNote("b.md", "---\ntitle: B\n---\n\n# B\n");
    expect(auditNote(missing, { resolveLink: () => null }).some(
      (i) => i.category === "frontmatter-missing" && i.message.includes("title"),
    )).toBe(true);
    expect(auditNote(present, { resolveLink: () => null }).some(
      (i) => i.category === "frontmatter-missing",
    )).toBe(false);
  });

  it("does not flag a hybrid YAML-frontmatter .adoc file as missing title", () => {
    // YAML frontmatter wins over `:attr:` parsing; the audit must fall back to
    // the frontmatter fields instead of producing a false "missing title".
    const hybrid = adocNote("docs/hybrid.adoc", "---\ntitle: Hybrid\n---\n\n# Hybrid\n");
    const issues = auditNote(hybrid, { resolveLink: () => null })
      .filter((i) => i.category === "frontmatter-missing");
    expect(issues).toEqual([]);
    // and it still flags a hybrid file whose frontmatter lacks the field
    const lacking = adocNote("docs/lacking.adoc", "---\nstatus: draft\n---\n\n# Lacking\n");
    const flagged = auditNote(lacking, { resolveLink: () => null })
      .filter((i) => i.category === "frontmatter-missing");
    expect(flagged).toHaveLength(1);
    expect(flagged[0].message).toContain("title");
  });
});

describe("issue #379 — metadata index property aggregation (All Properties)", () => {
  it("includes .adoc header keys alongside YAML .md keys and honours the switch", async () => {
    const files: Record<string, string> = {
      "guide.adoc": "= Guide\n:title: Guide\n:status: draft\n\nBody.\n",
      "note.md": "---\ntitle: Note\n---\n\n# Note\n",
    };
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
      fileExists: (p: string) => p in files,
    } as unknown as Vault;
    const index = new MetadataIndex(vault, new EventBus());
    await index.rebuildAll();

    expect(index.getPropertyFields("guide.adoc")).toEqual({ title: "Guide", status: "draft" });
    expect(index.getPropertyFields("note.md")).toEqual({ title: "Note" });
    expect(index.getPropertyKeys()).toEqual(["status", "title"]);
    expect(index.getPropertyKeyCounts().get("status")).toBe(1);
    expect(index.getPropertyValues("status")).toEqual(["draft"]);

    setAdocAttributeHeaderAsProperties(false);
    expect(index.getPropertyFields("guide.adoc")).toBeUndefined();
    expect(index.getPropertyKeys()).toEqual(["title"]);
  });
});

describe("issue #379 — settings registration & i18n", () => {
  it("registers both new settings in the search index with three-language labels", () => {
    const ids = SETTING_ROW_INDEX.map((r) => r.id);
    expect(ids).toContain("editor-adoc-header-properties");
    expect(ids).toContain("doc-audit-adoc-attributes");
    for (const row of SETTING_ROW_INDEX.filter(
      (r) => r.id === "editor-adoc-header-properties" || r.id === "doc-audit-adoc-attributes",
    )) {
      for (const key of [row.nameKey, row.descKey]) {
        expect(key).toBeDefined();
        const k = key!;
        expect(dictViews.en[k]).toBeTruthy();
        expect(dictViews.zh[k]).toBeTruthy();
        expect(zhHant[k]).toBeTruthy();
      }
    }
  });

  it("renders both independent switches in Settings and toggles each one", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const app = {
      plugins: {
        revision: new Store(0),
        settingsSections: new Store([]),
        list: () => [],
        getIssues: () => [],
      },
      workspace: {
        closeModal: vi.fn(),
        state: new Store({ theme: "system", fontSize: 16 }),
        propertiesInDocument: new Store("visible"),
        setPropertiesInDocument: vi.fn(),
        setTheme: vi.fn(),
        setFontSize: vi.fn(),
      },
      obsidianLoadReport: new Store([]),
      obsidianCss: {
        state: new Store({ enabled: true, themes: [], activeTheme: "", snippets: [] }),
      },
      vault: { vaultName: "test-vault" },
      commands: { revision: new Store(0), list: () => [] },
    } as never;
    try {
      requestSettingsSection("editor");
      await act(async () => {
        root.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
      });
      const adocToggle = host.querySelector<HTMLButtonElement>(
        '[data-testid="settings-adoc-header-properties-toggle"]',
      );
      expect(adocToggle?.getAttribute("aria-checked")).toBe("true");
      await act(async () => adocToggle?.click());
      expect(adocAttributeHeaderAsProperties.get()).toBe(false);
      expect(getAuditConfig().auditRequiredAttributesForAdoc).toBe(true);

      const nav = host.querySelector<HTMLButtonElement>('[data-testid="settings-nav-doc-audit"]');
      expect(nav).not.toBeNull();
      await act(async () => nav?.click());
      const auditToggle = host.querySelector<HTMLButtonElement>(
        '[data-testid="settings-audit-adoc-attributes"]',
      );
      expect(auditToggle?.getAttribute("aria-checked")).toBe("true");
      await act(async () => auditToggle?.click());
      expect(getAuditConfig().auditRequiredAttributesForAdoc).toBe(false);
      expect(adocAttributeHeaderAsProperties.get()).toBe(false);
    } finally {
      act(() => root.unmount());
      host.remove();
      requestSettingsSection("");
    }
  });
});
