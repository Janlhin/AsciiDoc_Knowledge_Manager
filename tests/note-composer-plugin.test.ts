// @vitest-environment jsdom
/**
 * Issue #70 — second pilot: note-composer contributes commands through the
 * plugin lifecycle. The command ids must stay stable, and disabling the plugin
 * must actually unregister them (no "fake switch" and no duplicate ids).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EditorView } from "@codemirror/view";
import { beforeEach, describe, expect, it } from "vitest";
import { CommandRegistry } from "@core/commands";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { noteComposerPlugin } from "../src/plugins/note-composer";

const IDS = ["editor:extract-selection", "editor:move-heading"] as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function fakeView(selectionEmpty = false): EditorView {
  return { state: { selection: { main: { empty: selectionEmpty } } } } as unknown as EditorView;
}

function harness() {
  let activeView: { path: string; view: EditorView } | null = {
    path: "source.md",
    view: fakeView(),
  };
  const commands = new CommandRegistry();
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    workspace: { getActiveFile: () => "source.md" },
    documents: { getActiveView: () => activeView },
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => (IDS as readonly string[]).includes(c.id));
  return {
    manager,
    commands,
    present,
    setActiveView: (view: typeof activeView) => {
      activeView = view;
    },
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("note-composer command plugin wiring (issue #70)", () => {
  it("is a real builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === "note-composer")?.pluginId).toBe("note-composer");
    expect(BUILTIN_PLUGINS.some((p) => p.id === "note-composer")).toBe(true);
    expect(getPluginName(noteComposerPlugin)).not.toBe("settings.section.noteComposer");
    expect(getPluginDescription(noteComposerPlugin)).not.toBe("settings.corePlugin.noteComposerDesc");
  });

  it("registers the unchanged command ids only while enabled, with active-file gating", async () => {
    const h = harness();
    await h.manager.register(noteComposerPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable("note-composer");
    expect(h.manager.isEnabled("note-composer")).toBe(true);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());

    const extract = h.present().find((c) => c.id === "editor:extract-selection");
    const move = h.present().find((c) => c.id === "editor:move-heading");
    expect(extract?.available?.()).toBe(true);
    expect(move?.available?.()).toBe(true);
    h.setActiveView({ path: "background.md", view: fakeView() });
    expect(extract?.available?.()).toBe(false);
    expect(move?.available?.()).toBe(false);
    h.setActiveView(null);
    expect(extract?.available?.()).toBe(false);
  });

  it("disables via the tracked disposers and can re-enable without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(noteComposerPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(2);

    const before = h.commands.revision.get();
    h.manager.disable("note-composer");
    expect(h.present()).toHaveLength(0);
    // exactly 2 command-registry bumps: one per tracked disposer
    expect(h.commands.revision.get() - before).toBe(2);

    await h.manager.enable("note-composer");
    expect(h.present()).toHaveLength(2);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(2);
  });

  it("resetToDefaults() restores the plugin and its commands", async () => {
    const h = harness();
    await h.manager.register(noteComposerPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === "note-composer")?.defaultEnabled).toBe(true);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled("note-composer")).toBe(true);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());

    h.manager.disable("note-composer");
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled("note-composer")).toBe(true);
    expect(h.present()).toHaveLength(2);
  });

  it("App.tsx no longer registers the composer commands directly", () => {
    const app = read("../src/app/App.tsx");
    expect(app).not.toContain("registerComposerCommands");
    const registrar = read("../src/features/editor/noteComposerCommands.ts");
    for (const id of IDS) expect(registrar).toContain(`id: "${id}"`);
  });
});
