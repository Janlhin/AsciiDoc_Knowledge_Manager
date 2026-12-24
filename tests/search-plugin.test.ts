// @vitest-environment jsdom
/**
 * Issue #70 — the global search panel is a real builtin plugin.
 *
 * The plugin owns the `app:show-search` command: it registers only while the
 * plugin is enabled, disappears on disable, and survives repeated
 * enable/disable with no duplicate id. The left-panel fallback (when the
 * persisted id points at the disabled Search panel, or at the Explorer) is
 * covered through the pure `resolveLeftPanel`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { resolveLeftPanel } from "../src/features/explorer/explorerPanel";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { searchPlugin } from "../src/plugins/search";

const ID = "search" as const;
const CMD = "app:show-search" as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function harness() {
  const setLeftPanel = vi.fn();
  const commands = new CommandRegistry();
  const app = {
    workspace: { setLeftPanel },
    documents: {},
    metadata: {},
    events: { on: () => () => {} },
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => c.id === CMD);
  return { manager, commands, present, setLeftPanel };
}

beforeEach(() => {
  localStorage.clear();
});

describe("search plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(searchPlugin)).not.toBe("settings.corePlugin.search");
    expect(getPluginDescription(searchPlugin)).not.toBe("settings.corePlugin.searchDesc");
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.defaultEnabled).toBe(true);
  });

  it("registers the unchanged command only while enabled, with the original hotkey", async () => {
    const h = harness();
    await h.manager.register(searchPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);
    expect(h.present()[0]?.hotkey).toBe("Mod+Shift+F");

    h.present()[0]?.callback();
    expect(h.setLeftPanel).toHaveBeenCalledWith("search");
  });

  it("disables via the tracked disposer and can re-enable without a duplicate id", async () => {
    const h = harness();
    await h.manager.register(searchPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);

    const before = h.commands.revision.get();
    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    // one revision bump per tracked disposer (one registered command)
    expect(h.commands.revision.get() - before).toBe(1);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(1);
  });

  it("resetToDefaults() restores the plugin to defaultEnabled=true", async () => {
    const h = harness();
    await h.manager.register(searchPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ID);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);
  });

  it("resolves the left panel across the plugin-enabled matrix", () => {
    // both enabled: persisted search / stale id land on search
    expect(resolveLeftPanel("search", null, true, true)).toBe("search");
    expect(resolveLeftPanel("some-stale-id", null, true, true)).toBe("search");
    expect(resolveLeftPanel("explorer", null, true, true)).toBe("explorer");

    // search disabled, explorer enabled: degrade to Explorer
    expect(resolveLeftPanel("search", null, true, false)).toBe("explorer");
    expect(resolveLeftPanel("explorer", null, true, false)).toBe("explorer");
    expect(resolveLeftPanel("some-stale-id", null, true, false)).toBe("explorer");

    // explorer disabled, search enabled: degrade to search
    expect(resolveLeftPanel("explorer", null, false, true)).toBe("search");
    expect(resolveLeftPanel("some-stale-id", null, false, true)).toBe("search");

    // persisted a disabled panel, the other available: degrade, not the disabled one
    expect(resolveLeftPanel("search", null, false, false)).toBeNull();
    expect(resolveLeftPanel("explorer", null, false, false)).toBeNull();
    expect(resolveLeftPanel("some-stale-id", null, false, false)).toBeNull();

    // bookmarks stays reachable regardless; a compat panel wins
    expect(resolveLeftPanel("bookmarks", null, false, false)).toBe("bookmarks");
    expect(resolveLeftPanel("search", "obsidian:view:recent", false, false)).toBe("compat");
  });

  it("App.tsx no longer registers the search command directly; the registrar owns it", () => {
    const app = read("../src/app/App.tsx");
    expect(app).not.toContain(`id: "${CMD}"`);
    const registrar = read("../src/features/search/searchCommands.ts");
    expect(registrar).toContain(`id: "${CMD}"`);
  });
});
