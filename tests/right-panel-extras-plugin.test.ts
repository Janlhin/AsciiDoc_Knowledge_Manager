// @vitest-environment jsdom
/**
 * Issue #70 — the second batch of right-panel features (footnotes / properties /
 * calendar / ai) are real built-in plugins:
 *  - the settings row carries the matching pluginId and the plugin is registered;
 *  - enable/disable really adds/removes the commands; repeated toggles cannot
 *    duplicate a command id;
 *  - the properties plugin owns both the all-properties and file-properties panels;
 *  - the calendar plugin owns the `app:show-calendar` command that opens its pane;
 *  - the ai row wires its existing "ai" settings partition via settingsSection;
 *  - the moved commands left App.tsx and live in their feature registrars;
 *  - every row label / description resolves through the i18n layer.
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
import { t, type I18nKey } from "@core/i18n";
import {
  builtinDefaultEnabledMap,
  CORE_PLUGIN_ROWS,
} from "../src/features/settings/corePluginRows";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { footnotesPlugin } from "../src/plugins/footnotes";
import { propertiesPlugin } from "../src/plugins/properties";
import { calendarPlugin } from "../src/plugins/calendar";
import { aiPlugin } from "../src/plugins/ai";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

type StubWorkspace = {
  setRightPanel: ReturnType<typeof vi.fn>;
};

interface CommandExpectation {
  id: string;
  /** expected workspace method called when the registered callback runs;
   *  omitted = callback needs full app deps (not run here) */
  method?: keyof StubWorkspace;
  /** expected argument, undefined = no argument */
  arg?: string;
}

interface PluginExpectation {
  id: string;
  rowId: string;
  plugin: typeof footnotesPlugin;
  commands: CommandExpectation[];
}

const PLUGINS: PluginExpectation[] = [
  {
    id: "footnotes",
    rowId: "footnotes",
    plugin: footnotesPlugin,
    commands: [
      {
        id: "app:show-footnotes",
        method: "setRightPanel",
        arg: "footnotes",
      },
    ],
  },
  {
    id: "properties",
    rowId: "properties",
    plugin: propertiesPlugin,
    commands: [
      {
        id: "app:show-all-properties",
        method: "setRightPanel",
        arg: "allproperties",
      },
      {
        id: "app:show-file-properties",
        method: "setRightPanel",
        arg: "fileproperties",
      },
    ],
  },
  {
    id: "calendar",
    rowId: "calendar",
    plugin: calendarPlugin,
    commands: [
      {
        id: "app:show-calendar",
        method: "setRightPanel",
        arg: "calendar",
      },
    ],
  },
  {
    id: "ai",
    rowId: "ai",
    plugin: aiPlugin,
    commands: [
      {
        id: "app:show-ai",
        method: "setRightPanel",
        arg: "ai",
      },
      // proofread composes a real LLM turn through vault/metadata/workspace;
      // its registration is asserted here, but the callback is not run in the
      // stub harness (no vault or index stubs).
      { id: "ai:proofread-note" },
    ],
  },
];

function harness() {
  const commands = new CommandRegistry();
  const workspace: StubWorkspace = {
    setRightPanel: vi.fn(),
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

describe("right-panel extras plugin wiring (issue #70)", () => {
  it.each(PLUGINS)("row $rowId wires pluginId $id with locale-aware labels", (p) => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === p.rowId);
    expect(row?.pluginId).toBe(p.id);
    expect(BUILTIN_PLUGINS.some((x) => x.id === p.id)).toBe(true);
    expect(getPluginName(p.plugin)).not.toBe(p.id);
    expect(getPluginDescription(p.plugin)).not.toBe(p.rowId);
    expect(row?.defaultEnabled).toBe(true);

    expect(t(row!.nameKey)).not.toBe(row!.nameKey);
    expect(t(row!.descKey)).not.toBe(row!.descKey);
  });

  it.each(PLUGINS)("$id: commands appear only while enabled, and run the real action", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: false });
    expect(
      h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id)),
    ).toHaveLength(0);

    await h.manager.enable(p.id);
    const present = h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id));
    expect(present).toHaveLength(p.commands.length);

    for (const expectation of p.commands) {
      const cmd = h.commands.list().find((c) => c.id === expectation.id);
      expect(cmd).not.toBeUndefined();
      if (expectation.method === undefined) continue;
      vi.clearAllMocks();
      cmd?.callback();
      expect(h.workspace[expectation.method]).toHaveBeenCalledTimes(1);
      if (expectation.arg === undefined) {
        expect(h.workspace[expectation.method]).toHaveBeenCalledWith();
      } else {
        expect(h.workspace[expectation.method]).toHaveBeenCalledWith(expectation.arg);
      }
    }
  });

  it.each(PLUGINS)("$id: disable unregisters, and re-enable cannot duplicate ids", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: true });
    expect(
      h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id)),
    ).toHaveLength(p.commands.length);

    h.manager.disable(p.id);
    expect(
      h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id)),
    ).toHaveLength(0);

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
    expect(
      h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id)),
    ).toHaveLength(p.commands.length);

    h.manager.disable(p.id);
    await h.manager.resetToDefaults();
    expect(h.manager.isEnabled(p.id)).toBe(true);
    expect(
      h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id)),
    ).toHaveLength(p.commands.length);
  });

  it("ai row wires its existing settings partition; calendar/footnotes/properties have none yet", () => {
    const aiRow = CORE_PLUGIN_ROWS.find((r) => r.id === "ai");
    expect(aiRow?.settingsSection).toBe("ai");

    for (const rowId of ["calendar", "footnotes", "properties"]) {
      const row = CORE_PLUGIN_ROWS.find((r) => r.id === rowId);
      expect(row?.settingsSection).toBeUndefined();
    }
  });

  it("App.tsx no longer registers the moved commands; registrars own them", () => {
    const app = read("../src/app/App.tsx");
    const moved = [
      "app:show-footnotes",
      "app:show-all-properties",
      "app:show-file-properties",
      "app:show-ai",
      "app:show-calendar",
      "ai:proofread-note",
    ];
    for (const id of moved) expect(app).not.toContain(`id: "${id}"`);

    // The proofread runner leaves the shell behind with the ai registrar.
    expect(app).not.toContain("startProofread");
    expect(read("../src/features/footnotes/footnotesCommands.ts")).toContain(
      'id: "app:show-footnotes"',
    );
    expect(read("../src/features/allproperties/propertiesCommands.ts")).toContain(
      'id: "app:show-all-properties"',
    );
    expect(read("../src/features/allproperties/propertiesCommands.ts")).toContain(
      'id: "app:show-file-properties"',
    );
    expect(read("../src/features/calendar/calendarCommands.ts")).toContain(
      'id: "app:show-calendar"',
    );
    expect(read("../src/features/ai/aiCommands.ts")).toContain('id: "app:show-ai"');
    expect(read("../src/features/ai/aiCommands.ts")).toContain('id: "ai:proofread-note"');
  });

  it("every new core-plugin row key resolves in both locales", () => {
    const rows = CORE_PLUGIN_ROWS.filter((r) =>
      ["footnotes", "properties", "calendar", "ai"].includes(r.id),
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(t(row.nameKey as I18nKey)).not.toBe(row.nameKey);
      expect(t(row.descKey as I18nKey)).not.toBe(row.descKey);
    }
  });
});
