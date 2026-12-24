// @vitest-environment jsdom
/**
 * Issue #70 — file-explorer is a real builtin plugin.
 *
 * The plugin owns the explorer command set: commands register only while the
 * plugin is enabled, disappear on disable, and survive repeated enable/disable
 * with no duplicate ids. The left-panel fallback (when the persisted id points
 * at the disabled Explorer) is covered through the pure `resolveLeftPanel`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { resolveLeftPanel } from "../src/features/explorer/explorerPanel";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { fileExplorerPlugin } from "../src/plugins/file-explorer";

const ID = "file-explorer" as const;
const IDS = [
  "app:show-file-explorer",
  "file-explorer:new-file-in-new-pane",
  "file-explorer:reveal-active-file",
  "file-explorer:copy-path",
  "file-explorer:copy-absolute-path",
  "file-explorer:open-in-new-tab",
  "file-explorer:open-to-right",
  "file-explorer:reveal-in-system",
  "file-explorer:open-in-default-app",
  "file-explorer:duplicate-file",
  "file-explorer:move-file",
  "file-explorer:new-folder",
] as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function harness() {
  let activeFile: string | null = "note.md";
  const splitActivePane = vi.fn(() => "pane-1");
  const openFile = vi.fn();
  const setLeftPanel = vi.fn();
  const reveal = vi.fn();
  const fileAction = vi.fn();
  const commands = new CommandRegistry();
  const app = {
    vault: {
      uniquePath: vi.fn(() => "Untitled.md"),
      create: vi.fn(async () => {}),
      getVaultPath: () => "/vault",
      adapter: { getVaultPath: () => "/vault" },
    },
    workspace: {
      getActiveFile: () => activeFile,
      splitActivePane,
      openFile,
      setLeftPanel,
      requestRevealInExplorer: reveal,
      requestExplorerFileAction: fileAction,
    },
    documents: {},
    metadata: {},
    events: { on: () => () => {} },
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
    mocks: { openFile, setLeftPanel, reveal, fileAction, splitActivePane },
  };
}

beforeEach(() => {
  localStorage.clear();
  const writeText = vi.fn(async () => "");
  Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});

describe("file-explorer plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(fileExplorerPlugin)).not.toBe("settings.corePlugin.fileExplorer");
    expect(getPluginDescription(fileExplorerPlugin)).not.toBe("settings.corePlugin.fileExplorerDesc");
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.defaultEnabled).toBe(true);
  });

  it("registers the unchanged command ids only while enabled, with active-file gating", async () => {
    const h = harness();
    await h.manager.register(fileExplorerPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());
    expect(h.present().find((c) => c.id === "file-explorer:new-file-in-new-pane")?.hotkey).toBe(
      "Mod+Shift+N",
    );

    const byId = (id: string) => h.present().find((c) => c.id === id);
    expect(byId("file-explorer:reveal-active-file")?.available?.()).toBe(true);
    expect(byId("file-explorer:copy-path")?.available?.()).toBe(true);
    expect(byId("file-explorer:new-folder")?.available).toBeUndefined();

    h.setActiveFile(null);
    expect(byId("file-explorer:reveal-active-file")?.available?.()).toBe(false);
    expect(byId("file-explorer:copy-path")?.available?.()).toBe(false);
    expect(byId("file-explorer:open-in-new-tab")?.available?.()).toBe(false);
  });

  it("calls the existing workspace/vault handlers from each command", async () => {
    const h = harness();
    await h.manager.register(fileExplorerPlugin, "builtin", { enabled: true });
    const byId = (id: string) => h.present().find((c) => c.id === id)!;

    byId("app:show-file-explorer").callback();
    expect(h.mocks.setLeftPanel).toHaveBeenCalledWith("explorer");

    byId("file-explorer:reveal-active-file").callback();
    expect(h.mocks.reveal).toHaveBeenCalledWith("note.md");

    byId("file-explorer:duplicate-file").callback();
    expect(h.mocks.fileAction).toHaveBeenCalledWith("duplicate", "note.md");

    byId("file-explorer:move-file").callback();
    expect(h.mocks.fileAction).toHaveBeenCalledWith("move", "note.md");

    byId("file-explorer:new-folder").callback();
    expect(h.mocks.fileAction).toHaveBeenCalledWith("new-folder", null);

    byId("file-explorer:open-to-right").callback();
    expect(h.mocks.openFile).toHaveBeenCalledWith("note.md", { paneId: "pane-1" });

    await byId("file-explorer:new-file-in-new-pane").callback();
    expect(h.mocks.openFile).toHaveBeenCalledWith("Untitled.md", { paneId: "pane-1" });
  });

  it("disables via the tracked disposers and can re-enable without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(fileExplorerPlugin, "builtin", { enabled: true });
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
    await h.manager.register(fileExplorerPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(IDS.length);

    h.manager.disable(ID);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(IDS.length);
  });

  it("falls back to a deterministic panel when the Explorer plugin is disabled", () => {
    // persisted / stale id resolves to Explorer only while enabled
    expect(resolveLeftPanel("explorer", null, true, true)).toBe("explorer");
    // Explorer disabled, search enabled → degrades to search
    expect(resolveLeftPanel("explorer", null, false, true)).toBe("search");
    expect(resolveLeftPanel("some-stale-id", null, false, true)).toBe("search");
    // other shell panels stay reachable regardless of the Explorer plugin state
    expect(resolveLeftPanel("bookmarks", null, false, true)).toBe("bookmarks");
    expect(resolveLeftPanel("search", null, false, true)).toBe("search");
    expect(resolveLeftPanel("bookmarks", null, true, true)).toBe("bookmarks");
    // a compat plugin-contributed panel wins over the persisted id
    expect(resolveLeftPanel("explorer", "obsidian:view:recent", false, false)).toBe("compat");
  });

  it("App.tsx no longer registers the explorer commands directly; other commands stay", () => {
    const app = read("../src/app/App.tsx");
    for (const id of IDS) expect(app).not.toContain(`id: "${id}"`);
    // workspace-owned commands are deliberately NOT moved with this plugin
    expect(app).toContain('id: "workspace:copy-url"');
    expect(app).toContain('id: "workspace:edit-file-title"');
    const registrar = read("../src/features/explorer/explorerCommands.ts");
    for (const id of IDS) expect(registrar).toContain(`id: "${id}"`);
  });
});
