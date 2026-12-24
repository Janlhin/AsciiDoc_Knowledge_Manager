// @vitest-environment jsdom
/**
 * Issue #70 — `workspace:manage` must be owned by the workspaces plugin, with a
 * stable id and a real lifecycle. The workspaces modal cannot stay open while
 * the plugin is disabled, and the command disappears on disable.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import { getPluginDescription, getPluginName, PluginManager, type AppHandle } from "@core/plugins";
import { Workspace } from "@core/workspace";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { workspacesPlugin } from "../src/plugins/workspaces";

const ID = "workspaces" as const;
const CMD = "workspace:manage" as const;
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function harness() {
  const events = new EventBus();
  const workspace = new Workspace(events);
  const commands = new CommandRegistry();
  const app = {
    vault: {},
    metadata: {},
    events,
    workspace,
    documents: {},
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  const present = () => commands.list().filter((c) => c.id === CMD);
  return { manager, commands, workspace, present };
}

beforeEach(() => {
  localStorage.clear();
});

describe("workspaces plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(workspacesPlugin)).not.toBe("settings.corePlugin.workspaces");
    expect(getPluginDescription(workspacesPlugin)).not.toBe("settings.corePlugin.workspacesDesc");
  });

  it("registers the unchanged id only while enabled, and opens the workspaces modal", async () => {
    const h = harness();
    await h.manager.register(workspacesPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    h.present()[0]?.callback();
    expect(h.workspace.state.get().modal).toBe("workspaces");
  });

  it("defaults to disabled when registered without options under builtin defaults", async () => {
    const h = harness();
    await h.manager.register(workspacesPlugin);
    expect(h.manager.isEnabled(ID)).toBe(false);
    expect(h.present()).toHaveLength(0);
  });

  it("a persisted preference takes precedence over the builtin default without options", async () => {
    localStorage.setItem("geode.plugins.enabled.v1", JSON.stringify({ [ID]: true }));
    const enabled = harness();
    await enabled.manager.register(workspacesPlugin);
    expect(enabled.manager.isEnabled(ID)).toBe(true);
    expect(enabled.present()).toHaveLength(1);

    localStorage.setItem("geode.plugins.enabled.v1", JSON.stringify({ [ID]: false }));
    const disabled = harness();
    await disabled.manager.register(workspacesPlugin);
    expect(disabled.manager.isEnabled(ID)).toBe(false);
    expect(disabled.present()).toHaveLength(0);
  });

  it("disabling closes an open workspaces modal and removes the command", async () => {
    const h = harness();
    await h.manager.register(workspacesPlugin, "builtin", { enabled: true });
    h.present()[0]?.callback();
    expect(h.workspace.state.get().modal).toBe("workspaces");

    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    expect(h.workspace.state.get().modal).toBeNull();
    // the former id can no longer be executed
    expect(h.commands.execute(CMD)).toBe(false);
  });

  it("re-enable after disable has no duplicate command ids", async () => {
    const h = harness();
    await h.manager.register(workspacesPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(1);
  });

  it("resetToDefaults() honours defaultEnabled=false, and re-enable still works", async () => {
    const h = harness();
    await h.manager.register(workspacesPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.defaultEnabled).toBe(false);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(false);
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
  });

  it("App.tsx no longer registers the command; the shell gates the modal on the plugin", () => {
    const appSrc = read("../src/app/App.tsx");
    expect(appSrc).not.toContain(`id: "${CMD}"`);
    expect(appSrc).toContain('app.plugins.isEnabled("workspaces")');
    expect(read("../src/features/workspaces/workspacesCommands.ts")).toContain(`id: "${CMD}"`);
  });
});
