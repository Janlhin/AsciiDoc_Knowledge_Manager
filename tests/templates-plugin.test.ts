// @vitest-environment jsdom
/**
 * Issue #70 — third batch: both template commands must be owned by the
 * templates plugin, keep their ids and one-shot picker-mode handoff, and
 * disappear cleanly on disable. No dependency on note-composer's plugin.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { templatePickerMode } from "@core/templates";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { templatesPlugin } from "../src/plugins/templates";

const ID = "templates" as const;
const IDS = ["editor:insert-template", "app:new-note-from-template"] as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

type Tab = { id: string; filePath: string | null; mode: string };

function harness() {
  let tab: Tab | null = { id: "t1", filePath: "source.md", mode: "preview" };
  const openModal = vi.fn();
  const setTabMode = vi.fn();
  const commands = new CommandRegistry();
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    workspace: { getActiveTab: () => tab, setTabMode, openModal },
    documents: {},
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => (IDS as readonly string[]).includes(c.id));
  return {
    manager,
    commands,
    present,
    openModal,
    setTabMode,
    setTab: (next: Tab | null) => {
      tab = next;
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  templatePickerMode.set("insert");
});

describe("templates command plugin wiring (issue #70, batch 3)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(templatesPlugin)).not.toBe("settings.templates");
    expect(getPluginDescription(templatesPlugin)).not.toBe("settings.corePlugin.templatesDesc");
  });

  it("registers unchanged ids only while enabled, with active-file gating and mode handoff", async () => {
    const h = harness();
    await h.manager.register(templatesPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());

    const insert = h.present().find((c) => c.id === "editor:insert-template");
    const create = h.present().find((c) => c.id === "app:new-note-from-template");
    expect(insert?.available?.()).toBe(true);
    h.setTab(null);
    expect(insert?.available?.()).toBe(false);

    h.setTab({ id: "t1", filePath: "source.md", mode: "preview" });
    insert?.callback();
    expect(h.setTabMode).toHaveBeenCalledWith("t1", "live");
    expect(templatePickerMode.get()).toBe("insert");
    expect(h.openModal).toHaveBeenCalledWith("templates");

    create?.callback();
    expect(templatePickerMode.get()).toBe("create");
    expect(h.openModal).toHaveBeenCalledTimes(2);
  });

  it("disables via the tracked disposers and re-enables without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(templatesPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(2);

    const before = h.commands.revision.get();
    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    expect(h.commands.revision.get() - before).toBe(2);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(2);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(2);
  });

  it("resetToDefaults() restores the plugin and both commands", async () => {
    const h = harness();
    await h.manager.register(templatesPlugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());

    h.manager.disable(ID);
    await h.manager.resetToDefaults();
    expect(h.present()).toHaveLength(2);
  });

  it("App.tsx no longer registers the template commands directly", () => {
    const app = read("../src/app/App.tsx");
    for (const cmd of IDS) expect(app).not.toContain(`id: "${cmd}"`);
    expect(app).not.toContain("templatePickerMode");
    const registrar = read("../src/features/palette/templateCommands.ts");
    for (const cmd of IDS) expect(registrar).toContain(`id: "${cmd}"`);
  });
});
