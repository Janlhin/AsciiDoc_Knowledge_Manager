// @vitest-environment jsdom
/**
 * Regression coverage for the always-on settings recovery shell: settings is
 * not a plugin, has no toggle in the core plugin list, and cannot be disabled
 * or removed from the plugin registry.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginManager, type AppHandle } from "@core/plugins";
import { CORE_PLUGIN_ROWS, builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

function makeManager(): PluginManager {
  const app = {
    vault: { remove: vi.fn(async () => {}) },
    commands: { register: () => () => {} },
    events: { on: () => () => {} },
    metadata: {},
    workspace: {},
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return manager;
}

afterEach(() => {
  localStorage.clear();
});

describe("settings stays an always-on recovery shell", () => {
  it("has no settings row in the plugin catalog or default-enabled map", () => {
    expect(
      CORE_PLUGIN_ROWS.some(
        (row) =>
          row.id === "settings" ||
          row.pluginId === "settings" ||
          (row.resetPluginIds ?? []).includes("settings"),
      ),
    ).toBe(false);
    expect("settings" in builtinDefaultEnabledMap()).toBe(false);
  });

  it("is not registered among built-in plugins and cannot be toggled off", async () => {
    expect(BUILTIN_PLUGINS.some((p) => p.id === "settings")).toBe(false);

    const manager = makeManager();
    for (const plugin of BUILTIN_PLUGINS) {
      await manager.register(
        { id: plugin.id, name: plugin.name, onload: () => {} },
        "builtin",
        { enabled: true },
      );
    }

    expect(manager.list().some((entry) => entry.plugin.id === "settings")).toBe(false);
    expect(manager.isEnabled("settings")).toBe(false);

    const revision = manager.revision.get();
    manager.disable("settings");
    manager.unregister("settings");
    expect(manager.revision.get()).toBe(revision);
    expect(manager.list().some((entry) => entry.plugin.id === "settings")).toBe(false);

    await manager.resetToDefaults();
    const stored = JSON.parse(localStorage.getItem("geode.plugins.enabled.v1") ?? "{}");
    expect(stored["settings"]).toBeUndefined();
  });

  it("keeps the open-settings command and modal mount in the app shell", () => {
    const appSource = read("../src/app/App.tsx");
    expect(appSource).toContain('id: "app:open-settings"');
    expect(appSource).toContain('ws.modal === "settings"');

    const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src/plugins");
    const pluginFiles = readdirSync(pluginDir).filter((f) => f.endsWith(".ts"));
    for (const file of pluginFiles) {
      expect(read(`../src/plugins/${file}`)).not.toContain('"app:open-settings"');
    }
  });
});
