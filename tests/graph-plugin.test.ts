// @vitest-environment jsdom
/**
 * Issue #70 — graph plugin wiring. The CPU graph and GPU graph share one plugin;
 * its three commands are present only while enabled and disappear on disable,
 * with stable ids/hotkeys and no duplicates across repeated toggles.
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
import { Store } from "@core/store";
import { GraphDisabledPlaceholder } from "../src/features/graph/GraphDisabledPlaceholder";
import {
  GRAPH_PLUGIN_ID,
  isGraphEnabled,
} from "../src/features/graph/graphEnabled";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { graphPlugin } from "../src/plugins/graph";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

// React 19 expects this flag when driving createRoot through act() outside a bundler.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const IDS = ["app:open-graph", "app:open-gpu-graph", "graph:open-local"] as const;

function harness() {
  const commands = new CommandRegistry();
  const openGraph = vi.fn();
  const openGpuGraph = vi.fn();
  const openLocalGraphRequest = new Store(false);
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    documents: {},
    commands,
    workspace: { openGraph, openGpuGraph, openLocalGraphRequest },
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () =>
    commands.list().filter((c) => (IDS as readonly string[]).includes(c.id));
  return { manager, commands, present, openGraph, openGpuGraph, openLocalGraphRequest };
}

beforeEach(() => {
  localStorage.clear();
});

describe("graph plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === "graph");
    expect(row?.pluginId).toBe("graph");
    expect(row?.defaultEnabled).toBe(true);
    expect(BUILTIN_PLUGINS.some((p) => p.id === "graph")).toBe(true);
    expect(getPluginName(graphPlugin)).not.toBe("cmdSource.graph");
    expect(getPluginDescription(graphPlugin)).not.toBe("settings.corePlugin.graphDesc");
  });

  it("registers the three unchanged ids/hotkeys while enabled and opens the views", async () => {
    const h = harness();
    await h.manager.register(graphPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(GRAPH_PLUGIN_ID);
    expect(h.present()).toHaveLength(3);
    const byId = new Map(h.present().map((c) => [c.id, c]));
    expect(byId.get("app:open-graph")?.hotkey).toBe("Mod+G");

    byId.get("app:open-graph")!.callback();
    expect(h.openGraph).toHaveBeenCalledTimes(1);
    byId.get("app:open-gpu-graph")!.callback();
    expect(h.openGpuGraph).toHaveBeenCalledTimes(1);

    h.openLocalGraphRequest.set(false);
    byId.get("graph:open-local")!.callback();
    expect(h.openLocalGraphRequest.get()).toBe(true);
    expect(h.openGraph).toHaveBeenCalledTimes(2);
  });

  it("disables via the tracked disposer and re-enables without duplicate ids", async () => {
    const h = harness();
    await h.manager.register(graphPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(3);

    h.manager.disable(GRAPH_PLUGIN_ID);
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(GRAPH_PLUGIN_ID);
    expect(h.present()).toHaveLength(3);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(3);
  });

  it("resetToDefaults() restores the graph plugin and its commands", async () => {
    const h = harness();
    await h.manager.register(graphPlugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(GRAPH_PLUGIN_ID)).toBe(true);
    expect(h.present()).toHaveLength(3);

    h.manager.disable(GRAPH_PLUGIN_ID);
    await h.manager.resetToDefaults();
    expect(h.present()).toHaveLength(3);
  });

  it("App.tsx no longer registers the graph commands directly; the feature module owns them", () => {
    const app = read("../src/app/App.tsx");
    expect(app).not.toContain('id: "app:open-graph"');
    expect(app).not.toContain('id: "app:open-gpu-graph"');
    expect(app).not.toContain('id: "graph:open-local"');
    const mod = read("../src/features/graph/graphCommands.ts");
    expect(mod).toContain('id: "app:open-graph"');
    expect(mod).toContain('id: "app:open-gpu-graph"');
    expect(mod).toContain('id: "graph:open-local"');
  });

  it("isGraphEnabled delegates to the plugin manager and defaults to enabled", () => {
    const enabled = { isEnabled: vi.fn(() => true) };
    expect(isGraphEnabled(enabled)).toBe(true);
    expect(enabled.isEnabled).toHaveBeenCalledWith(GRAPH_PLUGIN_ID);
    const disabled = { isEnabled: vi.fn(() => false) };
    expect(isGraphEnabled(disabled)).toBe(false);
    expect(isGraphEnabled(undefined)).toBe(true);
  });
});

describe("graph disabled placeholder (issue #70)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  });

  it("renders a clear disabled notice without mounting the real graph view", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(createElement(GraphDisabledPlaceholder));
    });
    const el = host!.querySelector('[data-testid="graph-disabled-placeholder"]');
    expect(el).not.toBeNull();
    expect(host!.querySelector("canvas")).toBeNull();
  });
});
