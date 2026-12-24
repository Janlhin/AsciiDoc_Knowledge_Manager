// @vitest-environment jsdom
/**
 * Issue #70 — `editor:file-recovery` must be owned by the file-recovery plugin,
 * with a stable id, active-file gating and a real lifecycle. The recovery modal
 * cannot stay open while the plugin is disabled, and the command disappears.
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
import { fileRecoveryPlugin } from "../src/plugins/file-recovery";

const ID = "file-recovery" as const;
const CMD = "editor:file-recovery" as const;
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

describe("file-recovery plugin wiring (issue #70)", () => {
  it("is a wired builtin row with locale-aware labels", () => {
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.pluginId).toBe(ID);
    expect(BUILTIN_PLUGINS.some((p) => p.id === ID)).toBe(true);
    expect(getPluginName(fileRecoveryPlugin)).not.toBe("settings.corePlugin.fileRecovery");
    expect(getPluginDescription(fileRecoveryPlugin)).not.toBe("settings.corePlugin.fileRecoveryDesc");
  });

  it("registers the unchanged id with active-file gating, and opens the recovery modal", async () => {
    const h = harness();
    await h.manager.register(fileRecoveryPlugin, "builtin", { enabled: false });
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    // no active file → command stays context-gated off
    expect(h.present()[0]?.available?.()).toBe(false);

    h.workspace.openFile("source.md");
    expect(h.present()[0]?.available?.()).toBe(true);
    h.present()[0]?.callback();
    expect(h.workspace.state.get().modal).toBe("recovery");
  });

  it("disabling closes an open recovery modal and removes the command", async () => {
    const h = harness();
    h.workspace.openFile("source.md");
    await h.manager.register(fileRecoveryPlugin, "builtin", { enabled: true });
    h.present()[0]?.callback();
    expect(h.workspace.state.get().modal).toBe("recovery");

    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);
    expect(h.workspace.state.get().modal).toBeNull();
    expect(h.commands.execute(CMD)).toBe(false);
  });

  it("re-enable after disable has no duplicate command ids", async () => {
    const h = harness();
    await h.manager.register(fileRecoveryPlugin, "builtin", { enabled: true });
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ID);
    expect(h.present()).toHaveLength(0);

    await h.manager.enable(ID);
    expect(h.present()).toHaveLength(1);
    expect(new Set(h.present().map((c) => c.id)).size).toBe(1);
  });

  it("resetToDefaults() restores defaultEnabled=true, and re-disable honours the reset", async () => {
    const h = harness();
    await h.manager.register(fileRecoveryPlugin, "builtin", { enabled: false });
    expect(CORE_PLUGIN_ROWS.find((r) => r.id === ID)?.defaultEnabled).toBe(true);

    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);

    h.manager.disable(ID);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(ID)).toBe(true);
    expect(h.present()).toHaveLength(1);
  });

  it("App.tsx no longer registers the command; the shell gates the modal on the plugin", () => {
    const appSrc = read("../src/app/App.tsx");
    expect(appSrc).not.toContain(`id: "${CMD}"`);
    expect(appSrc).toContain('app.plugins.isEnabled("file-recovery")');
    expect(read("../src/features/recovery/recoveryCommands.ts")).toContain(`id: "${CMD}"`);
  });
});
