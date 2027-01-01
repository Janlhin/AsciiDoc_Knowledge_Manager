// @vitest-environment jsdom
/**
 * Issue #70 — bookmarks is a real builtin plugin.
 *
 * The plugin owns the bookmark command set: commands register only while the
 * plugin is enabled, disappear on disable, and survive repeated enable/disable
 * with no duplicate ids. The left-panel fallback (when the persisted id points
 * at the disabled Bookmarks panel) is covered through the pure `resolveLeftPanel`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import {
  getPluginDescription,
  getPluginName,
  PluginManager,
  type AppHandle,
} from "@core/plugins";
import { Store } from "@core/store";
import { bookmarks } from "@core/bookmarks";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { resolveLeftPanel } from "../src/features/explorer/explorerPanel";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { bookmarksPlugin } from "../src/plugins/bookmarks";

const ID = "bookmarks" as const;
const IDS = [
  "bookmarks:bookmark-file",
  "bookmarks:bookmark-heading",
  "bookmarks:bookmark-block",
  "bookmarks:unbookmark",
  "bookmarks:bookmark-all-tabs",
  "bookmarks:bookmark-search",
  "bookmarks:read-later",
  "bookmarks:show",
] as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function harness() {
  let activeFile: string | null = "bm-test-note.md";
  const setLeftPanel = vi.fn();
  const commands = new CommandRegistry();
  const currentSearchQuery = new Store("");
  const state = new Store({
    root: {
      kind: "leaf",
      id: "leaf-1",
      tabs: [
        { id: "t1", filePath: "bm-test-note.md" },
        { id: "t2", filePath: "bm-other.md" },
        { id: "t3", filePath: null },
      ],
    },
  });
  const app = {
    vault: {},
    metadata: { getMetadata: () => undefined },
    events: { on: () => () => {} },
    documents: { getActiveView: () => null },
    workspace: {
      getActiveFile: () => activeFile,
      setLeftPanel,
      currentSearchQuery,
      state,
    },
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => (IDS as readonly string[]).includes(c.id));
  return {
    manager,
    commands,
    present,
    setActiveFile: (p: string | null) => {
      activeFile = p;
    },
    setLeftPanel,
    currentSearchQuery,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("bookmarks plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === ID);
    expect(row?.pluginId).toBe(ID);
    expect(row?.defaultEnabled).toBe(true);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(bookmarksPlugin)).not.toBe("cmdSource.bookmarks");
    expect(getPluginDescription(bookmarksPlugin)).not.toBe("settings.corePlugin.bookmarksDesc");
  });

  it("registers the unchanged command ids only while enabled, with active-file gating", async () => {
    const h = harness();
    await h.manager.register(bookmarksPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());

    const byId = (id: string) => h.present().find((c) => c.id === id);
    expect(byId("bookmarks:bookmark-file")?.available?.()).toBe(true);
    expect(byId("bookmarks:unbookmark")?.available?.()).toBe(false);
    expect(byId("bookmarks:bookmark-heading")?.available?.()).toBe(false);
    expect(byId("bookmarks:bookmark-block")?.available?.()).toBe(false);

    h.setActiveFile(null);
    expect(byId("bookmarks:bookmark-file")?.available?.()).toBe(false);
    expect(byId("bookmarks:unbookmark")?.available?.()).toBe(false);
  });

  it("runs the existing workspace / core bookmarks handlers from each command", async () => {
    const h = harness();
    await h.manager.register(bookmarksPlugin, "builtin", { enabled: true });
    const byId = (id: string) => h.present().find((c) => c.id === id)!;

    byId("bookmarks:show").callback();
    expect(h.setLeftPanel).toHaveBeenCalledWith("bookmarks");

    // bookmark-file toggles the core file bookmark store on the active file.
    const target = "bm-test-note.md";
    expect(bookmarks.isFileBookmarked(target)).toBe(false);
    byId("bookmarks:bookmark-file").callback();
    expect(bookmarks.isFileBookmarked(target)).toBe(true);
    expect(byId("bookmarks:unbookmark")?.available?.()).toBe(true);

    // bookmark-search adds the live query as a search bookmark.
    h.currentSearchQuery.set("alpha query");
    byId("bookmarks:bookmark-search").callback();
    const search = bookmarks.items.get().find((b) => b.type === "search");
    expect(search).toMatchObject({ type: "search", query: "alpha query" });
  });

  it("bookmarks:read-later adds the active file to the 稍后阅读 group (issue #481)", async () => {
    const h = harness();
    await h.manager.register(bookmarksPlugin, "builtin", { enabled: true });
    const byId = (id: string) => h.present().find((c) => c.id === id)!;

    expect(byId("bookmarks:read-later").available?.()).toBe(true);
    byId("bookmarks:read-later").callback();

    const group = bookmarks.items
      .get()
      .find((b) => b.type === "group" && b.title === "稍后阅读");
    expect(group).toMatchObject({ type: "group", title: "稍后阅读" });
    if (!group || group.type !== "group") throw new Error("read-later group missing");
    expect(
      group.items.some((i) => i.type === "file" && i.path === "bm-test-note.md"),
    ).toBe(true);

    // no active file → command unavailable
    h.setActiveFile(null);
    expect(byId("bookmarks:read-later").available?.()).toBe(false);
  });

  it("disables via the tracked disposers and can re-enable without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(bookmarksPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(IDS.length);

    const before = h.commands.revision.get();
    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    // one revision bump per tracked disposer (one per registered command)
    expect(h.commands.revision.get() - before).toBe(IDS.length);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(IDS.length);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(IDS.length);
  });

  it("resetToDefaults() restores the plugin to defaultEnabled=true", async () => {
    const h = harness();
    await h.manager.register(bookmarksPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(IDS.length);

    h.manager.disable(ID);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(IDS.length);
  });

  it("falls back to the search panel when the Bookmarks plugin is disabled", () => {
    // The shared left-panel resolver gates explorer/search; the shell maps a
    // disabled bookmarks id to "search" before calling it (see App.tsx).
    const app = read("../src/app/App.tsx");
    const ribbon = read("../src/app/Ribbon.tsx");
    expect(app).toContain('ws.leftPanel === "bookmarks" && !bookmarksEnabled');
    expect(ribbon).toContain('{bookmarksEnabled && (');
    expect(resolveLeftPanel("search", null, false, true)).toBe("search");
    // explorer gating stays independent of bookmarks
    expect(resolveLeftPanel("explorer", null, true, true)).toBe("explorer");
    expect(resolveLeftPanel("explorer", null, false, true)).toBe("search");
    // a compat plugin-contributed panel wins over the persisted id
    expect(resolveLeftPanel("bookmarks", "obsidian:view:recent", false, true)).toBe("compat");
  });

  it("App.tsx no longer registers the bookmarks commands directly; the feature module owns them", () => {
    const app = read("../src/app/App.tsx");
    for (const id of IDS) expect(app).not.toContain(`id: "${id}"`);
    const registrar = read("../src/features/bookmarks/bookmarksCommands.ts");
    for (const id of IDS) expect(registrar).toContain(`id: "${id}"`);
  });
});
