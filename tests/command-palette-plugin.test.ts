// @vitest-environment jsdom
/**
 * Issue #70 — third batch: `app:command-palette` must be owned by the
 * command-palette plugin, with a stable id/hotkey and a real lifecycle.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { commandPalettePlugin } from "../src/plugins/command-palette";

const ID = "command-palette" as const;
const CMD = "app:command-palette" as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function harness() {
  const openModal = vi.fn();
  const commands = new CommandRegistry();
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    workspace: { openModal },
    documents: {},
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => c.id === CMD);
  return { manager, commands, present, openModal };
}

beforeEach(() => {
  localStorage.clear();
});

describe("command-palette command plugin wiring (issue #70, batch 3)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(commandPalettePlugin)).not.toBe("settings.section.commandPalette");
    expect(getPluginDescription(commandPalettePlugin)).not.toBe("settings.corePlugin.commandPaletteDesc");
  });

  it("registers the unchanged id and hotkey only while enabled, and opens the palette", async () => {
    const h = harness();
    await h.manager.register(commandPalettePlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);
    expect(h.present()[0]?.hotkey).toBe("Mod+P");
    h.present()[0]?.callback();
    expect(h.openModal).toHaveBeenCalledWith("palette");
  });

  it("disables via the tracked disposer and re-enables without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(commandPalettePlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);

    const before = h.commands.revision.get();
    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    expect(h.commands.revision.get() - before).toBe(1);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(1);
  });

  it("resetToDefaults() restores the plugin and its command", async () => {
    const h = harness();
    await h.manager.register(commandPalettePlugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ID);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);
  });

  it("App.tsx no longer registers the command directly", () => {
    expect(read("../src/app/App.tsx")).not.toContain(`id: "${CMD}"`);
    expect(read("../src/features/palette/commandPaletteCommands.ts")).toContain(`id: "${CMD}"`);
  });
});
