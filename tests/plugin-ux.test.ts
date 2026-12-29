// @vitest-environment jsdom
/**
 * issue #71/#72: the disable-warning preference must not suppress failure
 * detection, and the builtin reset must only touch enabled flags on builtin
 * records (never notes, external plugins or Obsidian compatibility plugins).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginManager, type AppHandle, type GeodePlugin } from "@core/plugins";
import { pluginWarningsMuted, setPluginWarningsMuted } from "@core/pluginWarnings";
import { t, type I18nKey } from "@core/i18n";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "@features/settings/corePluginRows";

const read = (p: string) => {
  const file = fileURLToPath(new URL(p, import.meta.url));
  if (!p.endsWith("SettingsModal.tsx")) return readFileSync(file, "utf8");
  const partsDir = join(dirname(file), "settingsSections");
  const parts = existsSync(partsDir)
    ? readdirSync(partsDir)
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .sort()
        .map((name) => readFileSync(join(partsDir, name), "utf8"))
    : [];
  return [readFileSync(file, "utf8"), ...parts].join("\n");
};

function makeManager() {
  const remove = vi.fn(async () => {});
  const app = {
    vault: { remove },
    commands: { register: () => () => {} },
    events: { on: () => () => {} },
    metadata: {},
    workspace: {},
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  // the production boot passes the shared row defaults; tests do the same
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return { manager, remove };
}

function plugin(id: string, onload: () => void = () => {}): GeodePlugin {
  return { id, name: id, onload };
}

afterEach(() => {
  localStorage.clear();
  setPluginWarningsMuted(false);
});

describe("plugin reset (issue #72)", () => {
  it("restores builtin defaults without touching external plugins or notes", async () => {
    localStorage.clear();
    const { manager, remove } = makeManager();

    // The "backlinks" row now wires the `backlinks` right-panel plugin; its
    // resetPluginIds still restores the separate `backlink-count` status-bar plugin.
    const backlinksRow = CORE_PLUGIN_ROWS.find((r) => r.id === "backlinks");
    expect(backlinksRow?.pluginId).toBe("backlinks");
    expect(backlinksRow?.resetPluginIds).toEqual(["backlink-count"]);

    await manager.register(plugin("random-note"), "builtin", { enabled: false });
    await manager.register(
      plugin("word-count", () => {
        throw new Error("onload exploded");
      }),
      "builtin",
      { enabled: true },
    );
    await manager.register(plugin("backlink-count"), "builtin", { enabled: false });

    const persistHook = vi.fn();
    await manager.register(plugin("external-hook"), "external", {
      enabled: true,
      persistEnabled: persistHook,
    });
    await manager.register(plugin("external-local"), "external", { enabled: true });

    expect(manager.isEnabled("random-note")).toBe(false);
    expect(manager.getLastError("word-count")).toBe("onload exploded");
    const revisionBefore = manager.revision.get();
    persistHook.mockClear(); // registration already persisted true; reset must not re-persist it

    const restored = await manager.resetToDefaults();

    expect(restored).toBe(2);
    expect(manager.isEnabled("random-note")).toBe(true);
    expect(manager.isEnabled("backlink-count")).toBe(true);
    expect(manager.isEnabled("word-count")).toBe(false);
    expect(manager.getLastError("word-count")).toBeUndefined();
    expect(manager.isEnabled("external-hook")).toBe(true);
    expect(manager.isEnabled("external-local")).toBe(true);
    expect(persistHook).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(manager.revision.get()).toBeGreaterThan(revisionBefore);

    // external/localStorage flags survive the builtin-only merge
    const stored = JSON.parse(localStorage.getItem("geode.plugins.enabled.v1") ?? "{}");
    expect(stored["external-local"]).toBe(true);
    expect(stored["random-note"]).toBe(true);
    expect(stored["word-count"]).toBe(false);
  });

  it("leaves builtins with no known default untouched", async () => {
    const { manager } = makeManager();
    await manager.register(plugin("future-builtin"), "builtin", { enabled: true });
    await manager.resetToDefaults();
    expect(manager.isEnabled("future-builtin")).toBe(true);
  });
});

describe("warning mute vs failure banner (issue #71)", () => {
  it("still exposes onload failures after the warning preference is muted", async () => {
    setPluginWarningsMuted(true);
    expect(pluginWarningsMuted.get()).toBe(true);

    const { manager } = makeManager();
    await manager.register(
      plugin("broken", () => {
        throw new Error("boom");
      }),
      "builtin",
      { enabled: true },
    );

    const issues = manager.getIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toBe("boom");
    expect(pluginWarningsMuted.get()).toBe(true);
  });

  it("renders the recovery banner independently from the mute switch", () => {
    const source = read("../src/features/settings/SettingsModal.tsx");
    const start = source.indexOf("function PluginIssueBanner");
    const end = source.indexOf("/* ---------------- Core plugins", start);
    expect(start).toBeGreaterThan(-1);
    const banner = source.slice(start, end);
    expect(banner).toContain("settings-plugin-issue-banner");
    expect(banner).toContain("settings-plugin-issue-reset");
    expect(banner).not.toContain("pluginWarningsMuted");
  });

  it("localizes every new warning / recovery string", () => {
    const keys: I18nKey[] = [
      "settings.pluginWarnMuted",
      "settings.pluginWarnMutedDesc",
      "settings.resetCorePlugins",
      "settings.pluginResetConfirmTitle",
      "settings.pluginResetConfirm",
      "settings.pluginResetDone",
      "settings.pluginDisableWarningTitle",
      "settings.pluginDisableWarning",
      "settings.corePluginGenericImpact",
      "settings.pluginIssueBanner",
    ];
    for (const key of keys) expect(t(key)).not.toBe(key);
  });
});
