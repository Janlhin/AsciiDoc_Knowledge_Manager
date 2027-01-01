// @vitest-environment jsdom
/**
 * Issue #476 — read-only `.obsidian/` config migration checker.
 *
 * Pins the scan classification (full / partial-with-unknown-keys-kept /
 * read-only ignored / unrecognised), the managed-vs-preserved top-level key
 * report for each RMW file, the strictly read-only contract (only
 * `listConfigDir` + `readConfig`, never `writeConfig`), malformed-file
 * handling, and the Markdown report in all three UI locales.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@core/i18n";
import {
  OBSIDIAN_FIDELITY_ORDER,
  renderObsidianConfigReport,
  scanObsidianConfig,
  type ObsidianConfigEntry,
  type ObsidianConfigReport,
} from "@core/obsidianConfigCheck";
import type { ConfigDirEntry } from "@core/vault";

/* ---------------- fake `.obsidian/` adapter (read + list + write spy) ---------------- */

interface FakeAdapter {
  adapter: {
    readConfig: (relPath: string) => Promise<string | null>;
    writeConfig: (relPath: string, content: string) => Promise<void>;
    listConfigDir: (relPath: string) => Promise<ConfigDirEntry[]>;
  };
  reads: string[];
  writes: Array<{ path: string; content: string }>;
  lists: string[];
}

/** Mirrors the real adapters: keys are paths relative to `.obsidian/`. */
function fakeAdapter(files: Record<string, string>): FakeAdapter {
  const reads: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const lists: string[] = [];
  const list = (relPath: string): ConfigDirEntry[] => {
    const prefix = relPath === "" ? "" : `${relPath.replace(/\/+$/, "")}/`;
    const names = new Map<string, boolean>();
    for (const key of Object.keys(files)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        if (!names.has(rest)) names.set(rest, false);
      } else {
        names.set(rest.slice(0, slash), true);
      }
    }
    return [...names.entries()]
      .map(([name, isDir]) => ({ name, isDir }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };
  return {
    adapter: {
      readConfig: async (relPath) => {
        reads.push(relPath);
        return Object.hasOwn(files, relPath) ? files[relPath] : null;
      },
      writeConfig: async (relPath, content) => {
        writes.push({ path: relPath, content });
      },
      listConfigDir: async (relPath) => {
        lists.push(relPath);
        return list(relPath);
      },
    },
    reads,
    writes,
    lists,
  };
}

/* ---------------- fixtures ---------------- */

const FULL_FILES: Record<string, string> = {
  "plugins/dataview/manifest.json": '{"id":"dataview"}',
  "plugins/dataview/main.js": "module.exports = {};",
  "plugins/dataview/styles.css": ".dataview {}",
  "plugins/dataview/data.json": '{"settings":{}}',
  "themes/Minimal/theme.css": ".theme {}",
  "themes/Minimal/manifest.json": '{"name":"Minimal"}',
  "snippets/wide.css": "body {}",
};

const PARTIAL_FILES: Record<string, string> = {
  "bookmarks.json": JSON.stringify({
    items: [{ type: "file", path: "a.md", ctime: 1 }],
    extraTop: "keep",
  }),
  "workspaces.json": JSON.stringify({ workspaces: { main: {} }, active: "main" }),
  "types.json": JSON.stringify({ types: { tags: "tags" }, other: 1 }),
  "appearance.json": JSON.stringify({
    cssTheme: "Minimal",
    enabledCssSnippets: ["wide"],
    theme: "obsidian",
    accentColor: "#fff",
  }),
  "community-plugins.json": JSON.stringify(["dataview"]),
};

const IGNORED_FILES: Record<string, string> = {
  "app.json": "not even json",
  "hotkeys.json": "{}",
  "core-plugins.json": "{}",
};

const UNKNOWN_FILES: Record<string, string> = {
  "mystery.json": "{}",
};

function fullSeed(): Record<string, string> {
  return { ...FULL_FILES, ...PARTIAL_FILES, ...IGNORED_FILES, ...UNKNOWN_FILES };
}

function entryOf(report: ObsidianConfigReport, path: string): ObsidianConfigEntry {
  const found = report.entries.find((e) => e.path === path);
  if (!found) throw new Error(`missing entry ${path}`);
  return found;
}

beforeEach(() => {
  setLocale("en");
});

afterEach(() => {
  setLocale("en");
});

/* ---------------- scan classification ---------------- */

describe("scanObsidianConfig — four fidelity classes (issue #476)", () => {
  it("classifies top-level files, plugin/theme/snippet files and unknown entries", async () => {
    const h = fakeAdapter(fullSeed());
    const report = await scanObsidianConfig(h.adapter);

    expect(report.hasConfigDir).toBe(true);
    expect(report.counts).toEqual({ full: 7, partial: 5, ignored: 3, unknown: 1 });

    const pathsOf = (fidelity: ObsidianConfigEntry["fidelity"]) =>
      report.entries.filter((e) => e.fidelity === fidelity).map((e) => e.path);

    // Full: read-only use or verbatim round-trip, ADKM never rewrites the file.
    expect(pathsOf("full")).toEqual([
      "plugins/dataview/data.json",
      "plugins/dataview/main.js",
      "plugins/dataview/manifest.json",
      "plugins/dataview/styles.css",
      "snippets/wide.css",
      "themes/Minimal/manifest.json",
      "themes/Minimal/theme.css",
    ]);
    // Partial: RMW files that keep unknown top-level keys.
    expect(pathsOf("partial")).toEqual([
      "appearance.json",
      "bookmarks.json",
      "community-plugins.json",
      "types.json",
      "workspaces.json",
    ]);
    // Ignored: Obsidian config files ADKM neither reads nor writes.
    expect(pathsOf("ignored")).toEqual(["app.json", "core-plugins.json", "hotkeys.json"]);
    expect(pathsOf("unknown")).toEqual(["mystery.json"]);

    // Entries come back grouped in fixed category order (full → partial → ignored → unknown).
    expect(report.entries.map((e) => e.fidelity)).toEqual([
      ...Array(7).fill("full"),
      ...Array(5).fill("partial"),
      ...Array(3).fill("ignored"),
      "unknown",
    ]);
    expect(OBSIDIAN_FIDELITY_ORDER).toEqual(["full", "partial", "ignored", "unknown"]);

    // Ignored top-level keys are listed explicitly (issue examples included).
    expect(report.ignoredTopLevel).toEqual(["app.json", "core-plugins.json", "hotkeys.json"]);
    expect(report.unknownTopLevel).toEqual(["mystery.json"]);
    expect(report.adkmOwnedTopLevel).toEqual([]);
  });

  it("records the owning module, managed keys and preserved unknown keys per file", async () => {
    const h = fakeAdapter(fullSeed());
    const report = await scanObsidianConfig(h.adapter);

    expect(entryOf(report, "bookmarks.json")).toMatchObject({
      topLevel: "bookmarks.json",
      kind: "file",
      fidelity: "partial",
      owner: "core/bookmarks.ts",
      managedKeys: ["items"],
      preservedKeys: ["extraTop"],
    });
    expect(entryOf(report, "workspaces.json")).toMatchObject({
      fidelity: "partial",
      owner: "core/workspaces.ts",
      managedKeys: ["workspaces"],
      preservedKeys: ["active"],
    });
    expect(entryOf(report, "types.json")).toMatchObject({
      fidelity: "partial",
      owner: "core/properties.ts",
      managedKeys: ["types"],
      preservedKeys: ["other"],
    });
    expect(entryOf(report, "appearance.json")).toMatchObject({
      fidelity: "partial",
      owner: "compat/obsidian/themes.ts",
      managedKeys: ["cssTheme", "enabledCssSnippets"],
      preservedKeys: ["accentColor", "theme"],
    });
    // community-plugins.json is a top-level array of enabled ids: no object keys.
    expect(entryOf(report, "community-plugins.json")).toMatchObject({
      fidelity: "partial",
      owner: "compat/obsidian/loader.ts",
      managedKeys: [],
      preservedKeys: [],
    });

    // Full-fidelity files carry the reader that uses them.
    expect(entryOf(report, "plugins/dataview/data.json")).toMatchObject({
      topLevel: "plugins",
      fidelity: "full",
      owner: "compat/obsidian/plugin.ts",
    });
    expect(entryOf(report, "plugins/dataview/main.js").owner).toBe("compat/obsidian/loader.ts");
    expect(entryOf(report, "plugins/dataview/manifest.json").owner).toBe(
      "compat/obsidian/loader.ts",
    );
    expect(entryOf(report, "plugins/dataview/styles.css").owner).toBe("compat/obsidian/loader.ts");
    expect(entryOf(report, "themes/Minimal/theme.css").owner).toBe("compat/obsidian/themes.ts");
    expect(entryOf(report, "themes/Minimal/manifest.json").owner).toBe(
      "compat/obsidian/themes.ts",
    );
    expect(entryOf(report, "snippets/wide.css")).toMatchObject({
      topLevel: "snippets",
      fidelity: "full",
      owner: "compat/obsidian/themes.ts",
    });

    // Ignored / unrecognised entries have no owner and no key report.
    expect(entryOf(report, "app.json")).toMatchObject({
      fidelity: "ignored",
      owner: null,
      managedKeys: [],
      preservedKeys: [],
    });
    expect(entryOf(report, "mystery.json")).toMatchObject({
      fidelity: "unknown",
      owner: null,
      managedKeys: [],
      preservedKeys: [],
    });
    for (const entry of report.entries) {
      expect(entry.issue).toBeUndefined();
    }
  });

  it("is strictly read-only: only lists and reads the five partial files, never writes", async () => {
    const h = fakeAdapter(fullSeed());
    await scanObsidianConfig(h.adapter);

    // Only the RMW files are parsed (to report managed / preserved keys).
    expect(h.reads).toEqual([
      "appearance.json",
      "bookmarks.json",
      "community-plugins.json",
      "types.json",
      "workspaces.json",
    ]);
    // No write API is ever touched — no one-click migration / write-back exists.
    expect(h.writes).toEqual([]);
    // Listing is limited to `.obsidian/` and the three known config directories.
    expect(h.lists).toEqual(["", "plugins", "plugins/dataview", "snippets", "themes", "themes/Minimal"]);
  });
});

/* ---------------- malformed input + edge layouts ---------------- */

describe("scanObsidianConfig — malformed and edge inputs", () => {
  it("flags invalid JSON, unexpected shapes and unreadable files without throwing", async () => {
    const files: Record<string, string> = {
      "bookmarks.json": "{not json",
      "types.json": "[1,2]",
      "community-plugins.json": '{"a":1}',
      "appearance.json": '{"cssTheme":"Minimal","accentColor":"#fff"}',
      "app.json": "ignored file is never parsed",
    };
    const h = fakeAdapter(files);
    const adapter = {
      ...h.adapter,
      readConfig: async (relPath: string) =>
        relPath === "workspaces.json" ? Promise.reject(new Error("EACCES")) : h.adapter.readConfig(relPath),
    };
    files["workspaces.json"] = '{"workspaces":{}}';

    const report = await scanObsidianConfig(adapter);

    expect(entryOf(report, "bookmarks.json")).toMatchObject({
      fidelity: "partial",
      issue: "invalid-json",
      managedKeys: ["items"],
      preservedKeys: [],
    });
    expect(entryOf(report, "types.json")).toMatchObject({
      fidelity: "partial",
      issue: "unexpected-shape",
      managedKeys: ["types"],
      preservedKeys: [],
    });
    expect(entryOf(report, "community-plugins.json")).toMatchObject({
      fidelity: "partial",
      issue: "unexpected-shape",
    });
    expect(entryOf(report, "workspaces.json")).toMatchObject({
      fidelity: "partial",
      issue: "unreadable",
      managedKeys: ["workspaces"],
      preservedKeys: [],
    });
    // Healthy file next to the broken ones still reports its preserved key.
    expect(entryOf(report, "appearance.json")).toMatchObject({
      fidelity: "partial",
      managedKeys: ["cssTheme", "enabledCssSnippets"],
      preservedKeys: ["accentColor"],
    });
    expect(entryOf(report, "appearance.json").issue).toBeUndefined();
    // Ignored files are never parsed, so garbage there is not an issue.
    expect(entryOf(report, "app.json")).toMatchObject({ fidelity: "ignored" });
    expect(entryOf(report, "app.json").issue).toBeUndefined();
  });

  it("reports nested unknown files/dirs opaquely and keeps ADKM's own snapshots dir out of the classes", async () => {
    const h = fakeAdapter({
      "plugins/loose.txt": "x",
      "plugins/demo/data.json": "{}",
      "plugins/demo/extra.txt": "x",
      "plugins/demo/nested/inner.json": "{}",
      "themes/Minimal/assets/font.woff2": "x",
      "snippets/notes.txt": "x",
      "custom/deep/file.json": "{}",
      "snapshots/abc.json": "{}",
    });
    const report = await scanObsidianConfig(h.adapter);

    // `snapshots/` is ADKM's own file-recovery store (core/backup/snapshots.ts),
    // not an Obsidian config: listed separately, not bucket-forced.
    expect(report.adkmOwnedTopLevel).toEqual(["snapshots"]);
    expect(report.entries.some((e) => e.topLevel === "snapshots")).toBe(false);

    expect(report.unknownTopLevel).toEqual(["custom"]);
    expect(
      report.entries
        .filter((e) => e.fidelity === "unknown")
        .map((e) => e.path),
    ).toEqual([
      "custom",
      "plugins/demo/extra.txt",
      "plugins/demo/nested",
      "plugins/loose.txt",
      "snippets/notes.txt",
      "themes/Minimal/assets",
    ]);
    // Unknown directories are not descended into (`custom/deep/file.json` and
    // `plugins/demo/nested/inner.json` never show up, never get read).
    expect(entryOf(report, "custom")).toMatchObject({ kind: "dir", topLevel: "custom", owner: null });
    expect(entryOf(report, "plugins/demo/nested")).toMatchObject({
      kind: "dir",
      topLevel: "plugins",
    });
    expect(entryOf(report, "themes/Minimal/assets")).toMatchObject({ kind: "dir" });
    expect(entryOf(report, "plugins/demo/data.json")).toMatchObject({ fidelity: "full" });
    expect(h.reads).toEqual([]);
    expect(h.writes).toEqual([]);
  });

  it("returns an empty report when the vault has no .obsidian entries", async () => {
    const h = fakeAdapter({});
    const report = await scanObsidianConfig(h.adapter);
    expect(report).toEqual({
      hasConfigDir: false,
      entries: [],
      ignoredTopLevel: [],
      unknownTopLevel: [],
      adkmOwnedTopLevel: [],
      counts: { full: 0, partial: 0, ignored: 0, unknown: 0 },
    });
    expect(h.reads).toEqual([]);
    expect(h.writes).toEqual([]);
  });
});

/* ---------------- Markdown report ---------------- */

describe("renderObsidianConfigReport — Markdown export (issue #476)", () => {
  const generatedAt = new Date(2026, 11, 31, 20, 52);

  it("renders every category, the owner/key details and the ignored top-level keys (en)", async () => {
    const report = await scanObsidianConfig(fakeAdapter(fullSeed()).adapter);
    const md = renderObsidianConfigReport(report, { generatedAt });

    expect(md.startsWith("# Obsidian config check report\n")).toBe(true);
    expect(md).toContain("Generated at 2026-12-31 20:52");
    expect(md).toContain("## Fully preserved (7)");
    expect(md).toContain("## Partially preserved (unknown keys kept) (5)");
    expect(md).toContain("## Read-only, ignored (3)");
    expect(md).toContain("## Unrecognized (1)");
    expect(md).toContain("## Ignored top-level keys\n\n- `app.json`\n- `core-plugins.json`\n- `hotkeys.json`");
    expect(md).toContain("- `plugins/dataview/data.json` — compat/obsidian/plugin.ts");
    expect(md).toContain("- `themes/Minimal/theme.css` — compat/obsidian/themes.ts");
    expect(md).toContain(
      "- `bookmarks.json` — core/bookmarks.ts; rewrites: `items`; keeps unknown keys: `extraTop`",
    );
    expect(md).toContain(
      "- `appearance.json` — compat/obsidian/themes.ts; rewrites: `cssTheme`, `enabledCssSnippets`; keeps unknown keys: `accentColor`, `theme`",
    );
    expect(md).toContain("- `community-plugins.json` — compat/obsidian/loader.ts\n");
    expect(md).toContain("## Unrecognized (1)");
    expect(md).toContain("## Unrecognized (1)\n\nEntries ADKM has no handler for; left on disk untouched.\n\n- `mystery.json`");
    expect(md).not.toContain("ADKM-owned");
  });

  it("renders the report in Simplified Chinese and Traditional Chinese", async () => {
    const report = await scanObsidianConfig(fakeAdapter(fullSeed()).adapter);

    setLocale("zh");
    const zh = renderObsidianConfigReport(report, { generatedAt });
    expect(zh.startsWith("# Obsidian 配置体检报告\n")).toBe(true);
    expect(zh).toContain("生成时间 2026-12-31 20:52");
    expect(zh).toContain("## 完全保真（7）");
    expect(zh).toContain("## 部分保真（保留未知键）（5）");
    expect(zh).toContain("## 只读忽略（3）");
    expect(zh).toContain("## 不识别（1）");
    expect(zh).toContain("## 被忽略顶层键\n\n- `app.json`\n- `core-plugins.json`\n- `hotkeys.json`");
    expect(zh).toContain("- `bookmarks.json` — core/bookmarks.ts；改写键：`items`；保留未知键：`extraTop`");

    setLocale("zh-Hant");
    const hant = renderObsidianConfigReport(report, { generatedAt });
    expect(hant.startsWith("# Obsidian 設定體檢報告\n")).toBe(true);
    expect(hant).toContain("## 完全保真（7）");
    expect(hant).toContain("## 部分保真（保留未知鍵）（5）");
    expect(hant).toContain("## 只讀忽略（3）");
    expect(hant).toContain("## 被忽略頂層鍵\n\n- `app.json`");
  });

  it("flags malformed files and lists ADKM-owned entries in the report", async () => {
    const report = await scanObsidianConfig(
      fakeAdapter({
        "bookmarks.json": "{broken",
        "snapshots/a.json": "{}",
        "app.json": "{}",
      }).adapter,
    );
    setLocale("en");
    const md = renderObsidianConfigReport(report, { generatedAt });
    expect(md).toContain("- `bookmarks.json` — core/bookmarks.ts (invalid JSON: ADKM cannot use this file)");
    expect(md).toContain("## ADKM-owned entries (not Obsidian config)\n\n- `snapshots`");
    setLocale("zh");
    const zh = renderObsidianConfigReport(report, { generatedAt });
    expect(zh).toContain("## ADKM 自有条目（非 Obsidian 配置）");
  });

  it("renders a short empty report when there is no .obsidian config", async () => {
    const report = await scanObsidianConfig(fakeAdapter({}).adapter);
    setLocale("en");
    const md = renderObsidianConfigReport(report, { generatedAt });
    expect(md).toContain("# Obsidian config check report");
    expect(md).toContain("No `.obsidian/` configuration found in this vault.");
    expect(md).not.toContain("## Fully preserved");
    setLocale("zh");
    expect(renderObsidianConfigReport(report, { generatedAt })).toContain(
      "此知识库中没有发现 `.obsidian/` 配置。",
    );
  });

  it("escapes backticks inside file paths in code spans", async () => {
    const report = await scanObsidianConfig(fakeAdapter({ "we`ird.json": "{}" }).adapter);
    const md = renderObsidianConfigReport(report, { generatedAt });
    expect(md).toContain("- `` we`ird.json ``");
  });
});
