// @vitest-environment jsdom
/**
 * Issue #70 — the four doc-tool features are real builtin plugins:
 *  - `doc-audit` (tools:doc-audit, singleton report tab),
 *  - `bilingual-align` (tools:bilingual-align, singleton report tab),
 *  - `ref-check` (tools:reference-check, singleton report tab),
 *  - `export` (app:export-html / app:export-pdf, no tab view).
 *
 * The settings row carries the matching pluginId; enable/disable really adds
 * and removes the commands; repeated toggles cannot duplicate an id; the
 * disabled tab view degrades to the shared placeholder. The vault-scan runners
 * and the export/print functions are mocked so this file exercises command
 * wiring, not the engines (those are covered by doc-audit / bilingual-align /
 * reference-check / export-adoc suites).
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
import { t, type I18nKey } from "@core/i18n";
import { builtinDefaultEnabledMap, CORE_PLUGIN_ROWS } from "../src/features/settings/corePluginRows";
import {
  DOC_AUDIT_PLUGIN_ID,
  BILINGUAL_ALIGN_PLUGIN_ID,
  REF_CHECK_PLUGIN_ID,
  isToolEnabled,
} from "../src/features/doc-tools/gating";
import { DocToolDisabledPlaceholder } from "../src/features/doc-tools/DisabledPlaceholder";
import { BUILTIN_PLUGINS } from "../src/plugins";
import { docAuditPlugin } from "../src/plugins/doc-audit";
import { bilingualAlignPlugin } from "../src/plugins/bilingual-align";
import { refCheckPlugin } from "../src/plugins/ref-check";
import { exportPlugin } from "../src/plugins/export";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

vi.mock("@core/audit/docAuditRunner", () => ({ runDocAudit: vi.fn(async () => null) }));
vi.mock("@core/audit/bilingualAlignRunner", () => ({ runBilingualAlign: vi.fn(async () => null) }));
vi.mock("@core/referenceReportRunner", () => ({ runReferenceCheck: vi.fn(async () => null) }));
vi.mock("@features/export/export", () => ({
  exportActiveNoteHtml: vi.fn(async () => undefined),
  printActiveNote: vi.fn(async () => undefined),
}));

import { runDocAudit } from "@core/audit/docAuditRunner";
import { runBilingualAlign } from "@core/audit/bilingualAlignRunner";
import { runReferenceCheck } from "@core/referenceReportRunner";
import { exportActiveNoteHtml, printActiveNote } from "@features/export/export";

const runDocAuditMock = vi.mocked(runDocAudit);
const runBilingualAlignMock = vi.mocked(runBilingualAlign);
const runReferenceCheckMock = vi.mocked(runReferenceCheck);
const exportHtmlMock = vi.mocked(exportActiveNoteHtml);
const exportPdfMock = vi.mocked(printActiveNote);

interface CommandExpectation {
  id: string;
  /** expected workspace method called when the command fires, if any */
  workspaceMethod?: "openDocAudit" | "openBilingualAlign" | "openReferenceCheck";
  /** mocked side-effect the command fires */
  sideEffect?: typeof runDocAuditMock;
}

interface PluginExpectation {
  id: string;
  rowId: string;
  plugin: typeof docAuditPlugin;
  commands: CommandExpectation[];
}

const REPORT_PLUGINS: PluginExpectation[] = [
  {
    id: DOC_AUDIT_PLUGIN_ID,
    rowId: "doc-audit",
    plugin: docAuditPlugin,
    commands: [
      {
        id: "tools:doc-audit",
        workspaceMethod: "openDocAudit",
        sideEffect: runDocAuditMock,
      },
    ],
  },
  {
    id: BILINGUAL_ALIGN_PLUGIN_ID,
    rowId: "bilingual-align",
    plugin: bilingualAlignPlugin,
    commands: [
      {
        id: "tools:bilingual-align",
        workspaceMethod: "openBilingualAlign",
        sideEffect: runBilingualAlignMock,
      },
    ],
  },
  {
    id: REF_CHECK_PLUGIN_ID,
    rowId: "ref-check",
    plugin: refCheckPlugin,
    commands: [
      {
        id: "tools:reference-check",
        workspaceMethod: "openReferenceCheck",
        sideEffect: runReferenceCheckMock,
      },
    ],
  },
];

const EXPORT_COMMANDS: CommandExpectation[] = [
  { id: "app:export-html" },
  { id: "app:export-pdf" },
];

const ALL_PLUGINS: PluginExpectation[] = [
  ...REPORT_PLUGINS,
  { id: "export", rowId: "export", plugin: exportPlugin, commands: EXPORT_COMMANDS },
];

type StubWorkspace = {
  openDocAudit: ReturnType<typeof vi.fn>;
  openBilingualAlign: ReturnType<typeof vi.fn>;
  openReferenceCheck: ReturnType<typeof vi.fn>;
  getActiveFile: ReturnType<typeof vi.fn>;
};

interface Harness {
  manager: PluginManager;
  commands: CommandRegistry;
  workspace: StubWorkspace;
  app: unknown;
}

function harness(): Harness {
  const commands = new CommandRegistry();
  const workspace: StubWorkspace = {
    openDocAudit: vi.fn(),
    openBilingualAlign: vi.fn(),
    openReferenceCheck: vi.fn(),
    getActiveFile: vi.fn(() => "note.md"),
  };
  const app = {
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
    documents: {},
    commands,
    workspace,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return { manager, commands, workspace, app };
}

beforeEach(() => {
  localStorage.clear();
  runDocAuditMock.mockClear();
  runBilingualAlignMock.mockClear();
  runReferenceCheckMock.mockClear();
  exportHtmlMock.mockClear();
  exportPdfMock.mockClear();
});

describe("doc-tool plugin wiring (issue #70)", () => {
  it.each(ALL_PLUGINS)("row $rowId wires pluginId $id with locale-aware labels", (p) => {
    const row = CORE_PLUGIN_ROWS.find((r) => r.id === p.rowId);
    expect(row?.pluginId).toBe(p.id);
    expect(row?.defaultEnabled).toBe(true);
    expect(BUILTIN_PLUGINS.some((x) => x.id === p.id)).toBe(true);
    expect(getPluginName(p.plugin)).not.toBe(p.id);
    expect(getPluginDescription(p.plugin)).not.toBe(p.rowId);
  });

  it.each(ALL_PLUGINS)("$id: commands appear only while enabled, and run the real action", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: false });
    expect(h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id))).toHaveLength(0);

    await h.manager.enable(p.id);
    const present = h.commands.list().filter((c) => p.commands.some((e) => e.id === c.id));
    expect(present).toHaveLength(p.commands.length);

    for (const expectation of p.commands) {
      const cmd = h.commands.list().find((c) => c.id === expectation.id);
      expect(cmd).not.toBeUndefined();
      cmd!.callback();
      if (expectation.workspaceMethod) {
        expect(h.workspace[expectation.workspaceMethod]).toHaveBeenCalledTimes(1);
      }
      if (expectation.sideEffect) {
        expect(expectation.sideEffect).toHaveBeenCalledTimes(1);
      }
    }
  });

  it.each(REPORT_PLUGINS)("$id: command opens the singleton tab and fires the vault scan", async (p) => {
    const h = harness();
    await h.manager.register(p.plugin, "builtin", { enabled: true });
    const expectation = p.commands[0];
    const cmd = h.commands.list().find((c) => c.id === expectation.id)!;
    cmd.callback();
    expect(h.workspace[expectation.workspaceMethod!]).toHaveBeenCalledTimes(1);
    expect(expectation.sideEffect!).toHaveBeenCalledTimes(1);
  });

  it("export commands gate on an active file and fire the mocked export/print", async () => {
    const h = harness();
    await h.manager.register(exportPlugin, "builtin", { enabled: true });
    const byId = (id: string) => h.commands.list().find((c) => c.id === id);

    expect(byId("app:export-html")?.available?.()).toBe(true);
    expect(byId("app:export-pdf")?.available?.()).toBe(true);

    byId("app:export-html")!.callback();
    expect(exportHtmlMock).toHaveBeenCalledTimes(1);
    byId("app:export-pdf")!.callback();
    expect(exportPdfMock).toHaveBeenCalledTimes(1);

    h.workspace.getActiveFile.mockReturnValue(null);
    expect(byId("app:export-html")?.available?.()).toBe(false);
    expect(byId("app:export-pdf")?.available?.()).toBe(false);
  });

  it.each(ALL_PLUGINS)("$id: disable unregisters, and re-enable cannot duplicate ids", async (p) => {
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

  it.each(ALL_PLUGINS)("$id: resetToDefaults() restores defaultEnabled=true and the commands", async (p) => {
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

  it("App.tsx no longer registers the moved commands; the registrars own them", () => {
    const app = read("../src/app/App.tsx");
    const moved = [
      "tools:doc-audit",
      "tools:bilingual-align",
      "tools:reference-check",
      "app:export-html",
      "app:export-pdf",
    ];
    for (const id of moved) expect(app).not.toContain(`id: "${id}"`);

    expect(read("../src/features/docaudit/docAuditCommands.ts")).toContain(
      'id: "tools:doc-audit"',
    );
    expect(read("../src/features/bilingualalign/bilingualAlignCommands.ts")).toContain(
      'id: "tools:bilingual-align"',
    );
    expect(read("../src/features/refcheck/refCheckCommands.ts")).toContain(
      'id: "tools:reference-check"',
    );
    expect(read("../src/features/export/exportCommands.ts")).toContain('id: "app:export-html"');
    expect(read("../src/features/export/exportCommands.ts")).toContain('id: "app:export-pdf"');
  });
});

describe("doc-tool disable gate (issue #70)", () => {
  it("isToolEnabled delegates to the plugin manager and defaults to enabled", () => {
    const enabled = { isEnabled: vi.fn(() => true) };
    expect(isToolEnabled(enabled, DOC_AUDIT_PLUGIN_ID)).toBe(true);
    expect(enabled.isEnabled).toHaveBeenCalledWith(DOC_AUDIT_PLUGIN_ID);

    const disabled = { isEnabled: vi.fn(() => false) };
    expect(isToolEnabled(disabled, BILINGUAL_ALIGN_PLUGIN_ID)).toBe(false);
    expect(disabled.isEnabled).toHaveBeenCalledWith(BILINGUAL_ALIGN_PLUGIN_ID);

    expect(isToolEnabled(undefined, REF_CHECK_PLUGIN_ID)).toBe(true);
  });

  it("localizes every new plugin row and placeholder string", () => {
    const keys: I18nKey[] = [
      "settings.corePlugin.docAudit",
      "settings.corePlugin.docAuditDesc",
      "settings.corePlugin.bilingualAlign",
      "settings.corePlugin.bilingualAlignDesc",
      "settings.corePlugin.refCheck",
      "settings.corePlugin.refCheckDesc",
      "settings.corePlugin.export",
      "settings.corePlugin.exportDesc",
      "doctools.disabledDesc",
      "doctools.docAuditDisabledTitle",
      "doctools.bilingualAlignDisabledTitle",
      "doctools.refCheckDisabledTitle",
    ];
    for (const key of keys) expect(t(key)).not.toBe(key);
  });
});

describe("doc-tool disabled placeholder (issue #70)", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  });

  it("renders the shared disabled notice without mounting the real report view", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        createElement(DocToolDisabledPlaceholder, {
          icon: "file-text",
          titleKey: "doctools.docAuditDisabledTitle",
          testId: "doc-audit-disabled-placeholder",
        }),
      );
    });
    const el = host!.querySelector('[data-testid="doc-audit-disabled-placeholder"]');
    expect(el).not.toBeNull();
    expect(host!.querySelector('[data-testid="doc-audit-view"]')).toBeNull();
  });
});
