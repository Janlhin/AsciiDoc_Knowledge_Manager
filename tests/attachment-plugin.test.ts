// @vitest-environment jsdom
/**
 * Issue #70 — attachment plugin wiring. The attachment preview tabs and the
 * `editor:attach-file` insert-attachment command share one builtin plugin; its
 * command is present only while enabled and disappears on disable, with a
 * stable id and no duplicate across repeated toggles.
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
import { AttachmentDisabledPlaceholder } from "../src/features/attachment/AttachmentDisabledPlaceholder";
import {
  ATTACHMENT_PLUGIN_ID,
  isAttachmentEnabled,
} from "../src/features/attachment/attachmentEnabled";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { attachmentPlugin } from "../src/plugins/attachment";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

// React 19 expects this flag when driving createRoot through act() outside a bundler.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ID = "editor:attach-file" as const;

function harness() {
  const activeView = {
    view: { state: { selection: { main: { from: 0, to: 0 } } } },
    path: "note.md",
  };
  const documents = { getActiveView: vi.fn(() => activeView) };
  const workspace = { getActiveFile: vi.fn(() => "note.md") };
  const commands = new CommandRegistry();
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    documents,
    commands,
    workspace,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => c.id === ID);
  return { manager, commands, present, documents, workspace };
}

beforeEach(() => {
  localStorage.clear();
});

describe("attachment plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === "attachment");
    expect(row?.pluginId).toBe(ATTACHMENT_PLUGIN_ID);
    expect(row?.defaultEnabled).toBe(true);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ATTACHMENT_PLUGIN_ID)).toBe(true);
    expect(getPluginName(attachmentPlugin)).not.toBe("settings.corePlugin.attachment");
    expect(getPluginDescription(attachmentPlugin)).not.toBe("settings.corePlugin.attachmentDesc");
  });

  it("registers the unchanged command id while enabled, with active-file gating", async () => {
    const h = harness();
    await h.manager.register(attachmentPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ATTACHMENT_PLUGIN_ID);
    expect(h.present()).toHaveLength(1);
    const cmd = h.present()[0];
    expect(cmd.available?.()).toBe(true);

    // no active file → command unavailable
    h.workspace.getActiveFile.mockReturnValue(null);
    expect(cmd.available?.()).toBe(false);

    // active file present but no live editor view → unavailable
    h.workspace.getActiveFile.mockReturnValue("note.md");
    h.documents.getActiveView.mockReturnValue(null);
    expect(cmd.available?.()).toBe(false);
  });

  it("disables via the tracked disposer and re-enables without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(attachmentPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ATTACHMENT_PLUGIN_ID);
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ATTACHMENT_PLUGIN_ID);
    expect(h.present()).toHaveLength(1);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(1);
  });

  it("resetToDefaults() restores the attachment plugin and its command", async () => {
    const h = harness();
    await h.manager.register(attachmentPlugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ATTACHMENT_PLUGIN_ID)).toBe(true);
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ATTACHMENT_PLUGIN_ID);
    await h.manager.resetToDefaults();
    expect(h.present()).toHaveLength(1);
  });

  it("App.tsx no longer registers the attach command directly; the registrar owns it", () => {
    const app = read("../src/app/App.tsx");
    expect(app).not.toContain("registerAttachCommand");
    expect(app).not.toContain(`id: "${ID}"`);
    const registrar = read("../src/features/editor/attachCommand.ts");
    expect(registrar).toContain(`id: "${ID}"`);
  });

  it("isAttachmentEnabled delegates to the plugin manager and defaults to enabled", () => {
    const enabled = { isEnabled: vi.fn(() => true) };
    expect(isAttachmentEnabled(enabled)).toBe(true);
    expect(enabled.isEnabled).toHaveBeenCalledWith(ATTACHMENT_PLUGIN_ID);
    const disabled = { isEnabled: vi.fn(() => false) };
    expect(isAttachmentEnabled(disabled)).toBe(false);
    expect(isAttachmentEnabled(undefined)).toBe(true);
  });
});

describe("attachment disabled placeholder (issue #70)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  });

  it("renders a clear disabled notice without mounting the real preview view", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(createElement(AttachmentDisabledPlaceholder));
    });
    const el = host!.querySelector('[data-testid="attachment-disabled-placeholder"]');
    expect(el).not.toBeNull();
    expect(host!.querySelector("img, audio, video, embed")).toBeNull();
  });
});
