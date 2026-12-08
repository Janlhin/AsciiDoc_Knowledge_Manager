// @vitest-environment jsdom
/**
 * Issue #70 — third batch: `slides:start` must be owned by the slides plugin,
 * keep its id and active-file gating, and disappear cleanly on disable.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { slidesPlugin } from "../src/plugins/slides";

const ID = "slides" as const;
const CMD = "slides:start" as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function harness() {
  let activeFile: string | null = "source.md";
  const openModal = vi.fn();
  const commands = new CommandRegistry();
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    workspace: { getActiveFile: () => activeFile, openModal },
    documents: {},
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => c.id === CMD);
  return {
    manager,
    commands,
    present,
    openModal,
    setActiveFile: (p: string | null) => {
      activeFile = p;
    },
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("slides command plugin wiring (issue #70, batch 3)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(slidesPlugin)).not.toBe("cmdSource.slides");
    expect(getPluginDescription(slidesPlugin)).not.toBe("settings.corePlugin.slidesDesc");
  });

  it("registers the unchanged id only while enabled, with active-file gating", async () => {
    const h = harness();
    await h.manager.register(slidesPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    expect(h.present()[0]?.available?.()).toBe(true);
    h.present()[0]?.callback();
    expect(h.openModal).toHaveBeenCalledWith("slides");

    h.setActiveFile(null);
    expect(h.present()[0]?.available?.()).toBe(false);
  });

  it("disables via the tracked disposer and re-enables without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(slidesPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);

    const before = h.commands.revision.get();
    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    expect(h.commands.revision.get() - before).toBe(1);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(1);
  });

  it("resetToDefaults() honours defaultEnabled=false, and re-enable still works", async () => {
    const h = harness();
    await h.manager.register(slidesPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.defaultEnabled).toBe(false);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(false);
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
  });

  it("App.tsx no longer registers the command directly", () => {
    expect(read("../src/app/App.tsx")).not.toContain(`id: "${CMD}"`);
    expect(read("../src/features/slides/slidesCommands.ts")).toContain(`id: "${CMD}"`);
  });
});
