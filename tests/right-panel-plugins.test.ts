// @vitest-environment jsdom
/**
 * Issue #70 — the four right-panel features (tags / outgoing-links / outline /
 * backlinks) are real built-in plugins:
 *  - the settings row carries the matching pluginId and the plugin is registered;
 *  - enable/disable really adds/removes the commands; repeated toggles cannot
 *    duplicate a command id;
 *  - the right-panel fallback resolver degrades a disabled persisted panel to
 *    the next available one (and reports null when none are available);
 *  - resetToDefaults() restores each plugin to its defaultEnabled=true.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry } from "@core/commands";
import {
  getPluginDescription,
  getPluginName,
  PluginManager,
  type AppHandle,
} from "@core/plugins";
import {
  resolveRightPanel,
  isPanelAvailable,
  isPluginOwnedRightPanel,
} from "@app/rightPanelRegistry";
import {
  builtinDefaultEnabledMap,
  CORE_PLUGIN_ROWS,
} from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { tagsPlugin } from "../src/plugins/tags";
import { outgoingLinksPlugin } from "../src/plugins/outgoing-links";
import { outlinePlugin } from "../src/plugins/outline";
import { backlinksPlugin } from "../src/plugins/backlinks";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

type StubWorkspace = {
  setRightPanel: ReturnType<typeof vi.fn>;
  openBacklinks: ReturnType<typeof vi.fn>;
  openOutgoingLinks: ReturnType<typeof vi.fn>;
  openOutline: ReturnType<typeof vi.fn>;
};

interface CommandExpectation {
  id: string;
  /** invoke the command against the stub workspace */
  invoke: (ws: StubWorkspace) => void;
  /** expected workspace method called */
  method: keyof StubWorkspace;
  /** expected argument, undefined = no argument */
  arg?: string;
}

interface PluginExpectation {
  id: string;
  rowId: string;
  plugin: typeof tagsPlugin;
  commands: CommandExpectation[];
}

const PLUGINS: PluginExpectation[] = [
  {
    id: "tags",
    rowId: "tags",
    plugin: tagsPlugin,
    commands: [
      {
        id: "app:show-tags",
        invoke: (ws) => ws.setRightPanel("tags"),
        method: "setRightPanel",
        arg: "tags",
      },
    ],
  },
  {
    id: "outgoing-links",
    rowId: "outgoing-links",
    plugin: outgoingLinksPlugin,
    commands: [
      {
        id: "app:show-outgoing-links",
        invoke: (ws) => ws.setRightPanel("outgoinglinks"),
        method: "setRightPanel",
        arg: "outgoinglinks",
      },
      {
        id: "outgoing-links:open-outgoing-links",
        invoke: (ws) => ws.openOutgoingLinks(),
        method: "openOutgoingLinks",
      },
    ],
  },
  {
    id: "outline",
    rowId: "outline",
    plugin: outlinePlugin,
    commands: [
      {
        id: "app:show-outline",
        invoke: (ws) => ws.setRightPanel("outline"),
        method: "setRightPanel",
        arg: "outline",
      },
      {
        id: "outline:open-outline",
        invoke: (ws) => ws.openOutline(),
        method: "openOutline",
      },
    ],
  },
  {
    id: "backlinks",
    rowId: "backlinks",
    plugin: backlinksPlugin,
    commands: [
      {
        id: "app:show-backlinks",
        invoke: (ws) => ws.setRightPanel("backlinks"),
        method: "setRightPanel",
        arg: "backlinks",
      },
      {
        id: "backlink:open-backlinks",
        invoke: (ws) => ws.openBacklinks(),
        method: "openBacklinks",
      },
    ],
  },
];

function harness() {
  const commands = new CommandRegistry();
  const workspace: StubWorkspace = {
    setRightPanel: vi.fn(),
    openBacklinks: vi.fn(),
    openOutgoingLinks: vi.fn(),
    openOutline: vi.fn(),
  };
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    workspace,
    documents: {},
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return { manager, commands, workspace };
}

beforeEach(() => {
  localStorage.clear();
});

describe("right-panel plugin wiring (issue #70)", () => {
  it.each(PLUGINS)("row $rowId wires pluginId $id with locale-aware labels", (p) => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === p.rowId);
    expect(row?.pluginId).toBe(p.id);
    expect(BUILTIN_PLUGINS.some((x) => x.id === p.id)).toBe(true);
    expect(getPluginName(p.plugin)).not.toBe(p.id);
    expect(getPluginDescription(p.plugin)).not.toBe(p.rowId);
    expect(row?.defaultEnabled).toBe(true);
  });

  it.each(PLUGINS)("$id: commands appear only while enabled, and run the real action", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: false });
    expect(h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id))).toHaveLength(0);

    await h.manager.enable(p.id);
    const present = h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id));
    expect(present).toHaveLength(p.commands.length);

    for (const expectation of p.commands) {
      const cmd = h.commands.list().find((c) => c.id === expectation.id);
      expect(cmd).not.toBeUndefined();
      cmd?.callback();
      if (expectation.arg === undefined) {
        expect(h.workspace[expectation.method]).toHaveBeenCalledTimes(1);
      } else {
        expect(h.workspace[expectation.method]).toHaveBeenCalledWith(expectation.arg);
      }
    }
  });

  it.each(PLUGINS)("$id: disable unregisters, and re-enable cannot duplicate ids", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: true });
    expect(h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id))).toHaveLength(
      p.commands.length,
    );

    h.manager.disable(p.id);
    expect(h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id))).toHaveLength(0);

    await h.manager.enable(p.id);
    const again = h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id));
    expect(again).toHaveLength(p.commands.length);
    expect(new Set(again.map((c) => c.id)).size).toBe(again.length);
  });

  it.each(PLUGINS)("$id: resetToDefaults() restores defaultEnabled=true and the commands", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: false });
    expect(await h.manager.resetToDefaults()).toBeGreaterThan(0);
    expect(h.manager.isEnabled(p.id)).toBe(true);
    expect(h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id))).toHaveLength(
      p.commands.length,
    );

    h.manager.disable(p.id);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(p.id)).toBe(true);
    expect(h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id))).toHaveLength(
      p.commands.length,
    );
  });

  it("backlinks row keeps the backlink-count reset link (separate status-bar plugin)", () => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === "backlinks");
    expect(row?.pluginId).toBe("backlinks");
    expect(row?.resetPluginIds).toEqual(["backlink-count"]);
    const map = builtinDefaultEnabledMap();
    expect(map["backlinks"]).toBe(true);
    expect(map["backlink-count"]).toBe(true);
  });

  it("App.tsx no longer registers the seven commands directly; registrars own them", () => {
    const app = read("../src/app/App.tsx");
    const moved = [
      "app:show-tags",
      "app:show-outgoing-links",
      "outgoing-links:open-outgoing-links",
      "app:show-outline",
      "outline:open-outline",
      "app:show-backlinks",
      "backlink:open-backlinks",
    ];
    for (const id of moved) expect(app).not.toContain(`id: "${id}"`);

    expect(read("../src/features/tags/tagsCommands.ts")).toContain('id: "app:show-tags"');
    expect(read("../src/features/outgoinglinks/outgoingLinksCommands.ts")).toContain(
      'id: "outgoing-links:open-outgoing-links"',
    );
    expect(read("../src/features/outline/outlineCommands.ts")).toContain(
      'id: "outline:open-outline"',
    );
    expect(read("../src/features/backlinks/backlinksCommands.ts")).toContain(
      'id: "backlink:open-backlinks"',
    );

    // The appearance toggle stays shell-owned: it flips showBacklinksInDocument,
    // not the right-sidebar backlinks panel.
    expect(app).toContain('id: "backlink:toggle-backlinks-in-document"');
  });
});

describe("right-panel fallback resolver (issue #70)", () => {
  const pluginIds = [
    "backlinks",
    "outgoing-links",
    "outline",
    "tags",
    "footnotes",
    "properties",
    "calendar",
    "ai",
  ];
  const enabledSet = new Set(pluginIds);
  const isEnabled = (id: string) => enabledSet.has(id);
  // The four original #70 right-panel plugins; disabling them leaves the
  // later-wired panels (footnotes / properties / calendar / ai) available.
  const owned = ["backlinks", "outgoing-links", "outline", "tags"];

  beforeEach(() => {
    enabledSet.clear();
    pluginIds.forEach((id) => enabledSet.add(id));
  });

  it("recognizes every plugin-owned panel", () => {
    expect(isPluginOwnedRightPanel("backlinks")).toBe(true);
    expect(isPluginOwnedRightPanel("outgoinglinks")).toBe(true);
    expect(isPluginOwnedRightPanel("outline")).toBe(true);
    expect(isPluginOwnedRightPanel("tags")).toBe(true);
    expect(isPluginOwnedRightPanel("footnotes")).toBe(true);
    expect(isPluginOwnedRightPanel("allproperties")).toBe(true);
    expect(isPluginOwnedRightPanel("fileproperties")).toBe(true);
    expect(isPluginOwnedRightPanel("calendar")).toBe(true);
    expect(isPluginOwnedRightPanel("ai")).toBe(true);
    expect(isPanelAvailable("footnotes", isEnabled)).toBe(true);
  });

  it("keeps the persisted panel when its plugin is enabled", () => {
    expect(resolveRightPanel("outline", [], isEnabled)).toBe("outline");
    expect(resolveRightPanel("tags", [], isEnabled)).toBe("tags");
    expect(resolveRightPanel("footnotes", [], isEnabled)).toBe("footnotes");
    expect(resolveRightPanel("allproperties", [], isEnabled)).toBe("allproperties");
    expect(resolveRightPanel("fileproperties", [], isEnabled)).toBe("fileproperties");
    expect(resolveRightPanel("calendar", [], isEnabled)).toBe("calendar");
    expect(resolveRightPanel("ai", [], isEnabled)).toBe("ai");
  });

  it("falls back to the next available panel when the persisted plugin is disabled", () => {
    enabledSet.delete("outline");
    expect(resolveRightPanel("outline", [], isEnabled)).toBe("backlinks");

    enabledSet.delete("backlinks");
    expect(resolveRightPanel("backlinks", [], isEnabled)).toBe("outgoinglinks");

    enabledSet.delete("tags");
    expect(resolveRightPanel("tags", [], isEnabled)).toBe("outgoinglinks");
  });

  it("one properties plugin owns both the all- and file-properties panels", () => {
    enabledSet.delete("properties");
    expect(resolveRightPanel("allproperties", [], isEnabled)).toBe("backlinks");
    expect(resolveRightPanel("fileproperties", [], isEnabled)).toBe("backlinks");
  });

  it("returns null when every panel plugin is disabled", () => {
    enabledSet.clear();
    expect(resolveRightPanel("tags", [], isEnabled)).toBe(null);
    expect(resolveRightPanel("footnotes", [], isEnabled)).toBe(null);
  });

  it("an unknown persisted id degrades to backlinks, the historical default", () => {
    expect(resolveRightPanel("no-such-panel", [], isEnabled)).toBe("backlinks");
  });

  it("an unknown persisted id skips a disabled backlinks panel", () => {
    enabledSet.delete("backlinks");
    const resolved = resolveRightPanel("no-such-panel", [], isEnabled);
    expect(resolved).not.toBe("backlinks");
    expect(isPanelAvailable(resolved ?? "", isEnabled)).toBe(true);
    expect(resolved).toBe("outgoinglinks");
  });

  it("an unknown persisted id falls through to a non-owned panel when all owned plugins are disabled", () => {
    owned.forEach((id) => enabledSet.delete(id));
    expect(resolveRightPanel("no-such-panel", [], isEnabled)).toBe("footnotes");
  });

  it("a compat-contributed panel matching the persisted id wins", () => {
    expect(resolveRightPanel("custom", [{ id: "custom" }], isEnabled)).toBe("custom");
  });

  it("App.tsx gates the backlinks tab on availability and renders the body from the resolved panel", () => {
    const app = read("../src/app/App.tsx");
    expect(app).toMatch(/rightPanelAvailable\("backlinks"\)[\s\S]*?effectiveRight === "backlinks"/);
    expect(app).toMatch(/effectiveRight === "backlinks"[\s\S]*?<BacklinksPanel \/>/);
  });

  it("App.tsx keeps a defensive placeholder body when the resolver yields no panel", () => {
    const app = read("../src/app/App.tsx");
    expect(app).toContain('data-testid="right-panel-disabled"');
  });
});
