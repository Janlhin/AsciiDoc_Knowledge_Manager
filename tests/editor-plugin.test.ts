// @vitest-environment jsdom
/**
 * Issue #70 — the built-in editor (CodeMirror pane + command set) is a real
 * builtin plugin. Its inline editor commands and the format/block-ref/motion/
 * edit/link/table/search registrar suites register only while enabled,
 * disappear on disable, and survive repeated enable/disable with no duplicate
 * ids. The EditorPane view is gated against `plugins.isEnabled("editor")`; the
 * disabled state renders a placeholder instead of the real pane.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import {
  getPluginDescription,
  getPluginName,
  PluginManager,
  type AppHandle,
} from "@core/plugins";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { EditorDisabledPlaceholder } from "../src/features/editor/EditorDisabledPlaceholder";
import {
  EDITOR_PLUGIN_ID,
  isEditorEnabled,
} from "../src/features/editor/editorEnabled";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { editorPlugin } from "../src/plugins/editor";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

// React 19 expects this flag when driving createRoot through act() outside a bundler.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Inline editor commands owned by the editor plugin (App.tsx boot effect).
const INLINE_IDS = [
  "editor:toggle-fold-properties",
  "editor:toggle-line-numbers",
  "editor:toggle-readable-line-length",
  "editor:toggle-spellcheck",
  "editor:toggle-fold",
  "editor:fold-all",
  "editor:unfold-all",
  "editor:fold",
  "editor:unfold",
  "editor:focus",
  "editor:add-property",
  "editor:add-alias",
  "editor:add-tag",
  "editor:clear-metadata-properties",
  "editor:insert-date",
  "editor:insert-time",
  "editor:merge-file",
] as const;

// One or two commands from each registrar suite migrated with the plugin.
const SUITE_IDS = [
  "editor:toggle-bold",
  "editor:insert-footnote",
  "editor:copy-block-link",
  "editor:copy-block-embed",
  "editor:add-cursor-above",
  "editor:copy-line-down",
  "editor:indent",
  "editor:select-line",
  "editor:follow-link",
  "editor:open-link-in-new-leaf",
  "editor:table-insert-row-above",
  "editor:search",
  "editor:replace",
] as const;

const IDS = [...INLINE_IDS, ...SUITE_IDS] as const;

function harness() {
  const commands = new CommandRegistry();
  const workspace = {
    getActiveTab: () => null,
    getActiveFile: () => null,
    setTabMode: vi.fn(),
    propertiesInDocument: { get: () => "hidden" },
    setPropertiesInDocument: vi.fn(),
    requestAddProperty: vi.fn(),
    state: { get: () => ({ modal: null as string | null }) },
    openModal: vi.fn(),
  };
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    documents: { getActiveView: () => null },
    commands,
    workspace,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () =>
    commands.list().filter((c) => (IDS as readonly string[]).includes(c.id));
  return { manager, commands, present, workspace };
}

beforeEach(() => {
  localStorage.clear();
});

describe("editor plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === EDITOR_PLUGIN_ID);
    expect(row?.pluginId).toBe(EDITOR_PLUGIN_ID);
    expect(row?.defaultEnabled).toBe(true);
    expect(BUILTIN_PLUGINS.some((p) => p.id === EDITOR_PLUGIN_ID)).toBe(true);
    expect(getPluginName(editorPlugin)).not.toBe("settings.corePlugin.editor");
    expect(getPluginDescription(editorPlugin)).not.toBe("settings.corePlugin.editorDesc");
  });

  it("registers the unchanged ids/hotkeys only while enabled", async () => {
    const h = harness();
    await h.manager.register(editorPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(EDITOR_PLUGIN_ID);
    expect(h.present().map((c) => c.id).sort()).toEqual([...IDS].sort());

    const byId = new Map(h.present().map((c) => [c.id, c]));
    expect(byId.get("editor:add-property")?.hotkey).toBe("Mod+;");
    expect(byId.get("editor:toggle-bold")?.hotkey).toBe("Mod+B");
    expect(byId.get("editor:follow-link")?.hotkey).toBe("Alt+Enter");
    expect(byId.get("editor:search")?.hotkey).toBe("Mod+F");

    // active-file-gated suites are unavailable with no active editor view
    expect(byId.get("editor:clear-metadata-properties")?.available?.()).toBe(false);
    expect(byId.get("editor:insert-date")?.available?.()).toBe(false);
    expect(byId.get("editor:insert-time")?.available?.()).toBe(false);
  });

  it("disables via the tracked disposers and re-enables without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(editorPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(IDS.length);

    const before = h.commands.revision.get();
    h.manager.disable(EDITOR_PLUGIN_ID);
    expect(h.present()).toHaveLength(0);
    // one revision bump per tracked disposer (one per registered command)
    expect(h.commands.revision.get() - before).toBeGreaterThan(0);

    await h.manager.enable(EDITOR_PLUGIN_ID);
    expect(h.present()).toHaveLength(IDS.length);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(IDS.length);
  });

  it("resetToDefaults() restores the editor plugin and its commands", async () => {
    const h = harness();
    await h.manager.register(editorPlugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(EDITOR_PLUGIN_ID)).toBe(true);
    expect(h.present()).toHaveLength(IDS.length);

    h.manager.disable(EDITOR_PLUGIN_ID);
    await h.manager.resetToDefaults();
    expect(h.present()).toHaveLength(IDS.length);
  });

  it("App.tsx no longer registers the inline editor commands directly; the feature module owns them", () => {
    const app = read("../src/app/App.tsx");
    for (const id of INLINE_IDS) expect(app).not.toContain(`id: "${id}"`);
    const mod = read("../src/features/editor/editorCommands.ts");
    for (const id of INLINE_IDS) expect(mod).toContain(`id: "${id}"`);
    // the attachment command stays owned by the attachment plugin, not this one
    expect(mod).not.toContain('id: "editor:attach-file"');
  });

  it("isEditorEnabled delegates to the plugin manager and defaults to enabled", () => {
    const enabled = { isEnabled: vi.fn(() => true) };
    expect(isEditorEnabled(enabled)).toBe(true);
    expect(enabled.isEnabled).toHaveBeenCalledWith(EDITOR_PLUGIN_ID);
    const disabled = { isEnabled: vi.fn(() => false) };
    expect(isEditorEnabled(disabled)).toBe(false);
    expect(isEditorEnabled(undefined)).toBe(true);
  });
});

describe("editor disabled placeholder (issue #70)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  });

  it("renders a clear disabled notice without mounting the real editor pane", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(createElement(EditorDisabledPlaceholder));
    });
    const el = host!.querySelector('[data-testid="editor-disabled-placeholder"]');
    expect(el).not.toBeNull();
    // the real EditorPane owns its own CM host; the placeholder mounts neither.
    expect(host!.querySelector(".cm-editor")).toBeNull();
  });
});
