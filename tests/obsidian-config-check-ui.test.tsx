// @vitest-environment jsdom
/**
 * Issue #476 — Settings → Plugins → "Check Obsidian config" (read-only preflight).
 *
 * Renders the plugin-management section with a fake `.obsidian/` adapter and
 * pins: scan on demand (list + read only), per-file four-class listing,
 * ignored top-level keys, Markdown export through `saveTextFile`, empty and
 * error states, and the absence of any write-back / one-click migration control.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setLocale } from "@core/i18n";
import { PluginManager, type AppHandle } from "@core/plugins";
import { Store } from "@core/store";
import type { ConfigDirEntry } from "@core/vault";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { PluginsSection } from "@features/settings/settingsSections/PluginsSections";

const saveTextFile = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<"saved" | "cancelled"> => "saved"),
);
vi.mock("@core/export", () => ({ saveTextFile }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeAdapter {
  adapter: {
    readConfig: (relPath: string) => Promise<string | null>;
    writeConfig: (relPath: string, content: string) => Promise<void>;
    listConfigDir: (relPath: string) => Promise<ConfigDirEntry[]>;
  };
  reads: string[];
  writes: Array<{ path: string; content: string }>;
}

function fakeAdapter(files: Record<string, string>): FakeAdapter {
  const reads: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const list = (relPath: string): ConfigDirEntry[] => {
    const prefix = relPath === "" ? "" : `${relPath.replace(/\/+$/, "")}/`;
    const names = new Map<string, boolean>();
    for (const key of Object.keys(files)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        if (!names.has(rest)) names.set(rest, false);
      } else {
        names.set(rest.slice(0, slash), true);
      }
    }
    return [...names.entries()]
      .map(([name, isDir]) => ({ name, isDir }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };
  return {
    adapter: {
      readConfig: async (relPath) => {
        reads.push(relPath);
        return Object.hasOwn(files, relPath) ? files[relPath] : null;
      },
      writeConfig: async (relPath, content) => {
        writes.push({ path: relPath, content });
      },
      listConfigDir: async (relPath) => list(relPath),
    },
    reads,
    writes,
  };
}

const SEED: Record<string, string> = {
  "bookmarks.json": JSON.stringify({ items: [], extraTop: "keep" }),
  "appearance.json": JSON.stringify({ cssTheme: "Minimal", accentColor: "#fff" }),
  "app.json": "{}",
  "hotkeys.json": "{}",
  "core-plugins.json": "{}",
  "plugins/dataview/manifest.json": '{"id":"dataview"}',
  "plugins/dataview/main.js": "module.exports = {};",
  "plugins/dataview/data.json": '{"settings":{}}',
  "mystery.json": "{}",
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function makeApp(adapter: FakeAdapter["adapter"]) {
  const handle = {
    vault: { remove: vi.fn(async () => {}) },
    commands: { register: () => () => {} },
    events: { on: () => () => {} },
    metadata: {},
    workspace: {},
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(handle);
  manager.setBuiltinDefaults(builtinDefaultEnabledMap());
  return {
    plugins: manager,
    vault: { vaultName: "TestVault", getVaultPath: () => null, adapter },
    commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
    workspace: {
      closeModal: vi.fn(),
      state: new Store({ theme: "system", fontSize: 16 }),
      propertiesInDocument: new Store("visible"),
      setTheme: vi.fn(),
      setFontSize: vi.fn(),
      setPropertiesInDocument: vi.fn(),
    },
    obsidianLoadReport: new Store([]),
    obsidianCss: {
      state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
    },
  } as never;
}

async function renderSection(adapter: FakeAdapter["adapter"]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      createElement(
        AppContext.Provider,
        { value: makeApp(adapter) },
        createElement(PluginsSection, { setSection: () => {}, onReset: () => {} }),
      ),
    );
  });
}

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

function maybe(testid: string): HTMLElement | null {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  return el instanceof HTMLElement ? el : null;
}

/** Let the scan promise chain (list → read → setState) settle inside act(). */
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(testid: string) {
  await act(async () => {
    query(testid).click();
  });
  await flush();
}

function entryPaths(): string[] {
  return [...(host?.querySelectorAll('[data-testid="obsidian-config-entry"]') ?? [])].map(
    (el) => el.getAttribute("data-path") ?? "",
  );
}

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
  saveTextFile.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  localStorage.clear();
  setLocale("en");
});

describe("Settings → Plugins → Check Obsidian config (issue #476)", () => {
  it("scans .obsidian read-only on demand and lists every fidelity class + ignored top-level keys", async () => {
    const h = fakeAdapter(SEED);
    await renderSection(h.adapter);

    // Nothing is scanned until the user asks for it.
    expect(maybe("obsidian-config-check-run")).not.toBeNull();
    expect(maybe("obsidian-config-check-report")).toBeNull();
    expect(h.reads).toEqual([]);

    await click("obsidian-config-check-run");

    // The four classes are rendered as separate groups with the scanned files.
    expect(query("obsidian-config-group-full").textContent).toContain("plugins/dataview/data.json");
    expect(query("obsidian-config-group-partial").textContent).toContain("bookmarks.json");
    expect(query("obsidian-config-group-ignored").textContent).toContain("app.json");
    expect(query("obsidian-config-group-unknown").textContent).toContain("mystery.json");

    // Partial rows spell out the rewritten keys and the unknown keys kept on write.
    expect(query("obsidian-config-group-partial").textContent).toContain("items");
    expect(query("obsidian-config-group-partial").textContent).toContain("extraTop");

    // The ignored top-level keys are listed explicitly.
    const ignored = query("obsidian-config-check-ignored").textContent ?? "";
    expect(ignored).toContain("app.json");
    expect(ignored).toContain("hotkeys.json");
    expect(ignored).toContain("core-plugins.json");
    expect(ignored).not.toContain("mystery.json");

    // Read-only: the adapter's write path is never reached.
    expect(h.writes).toEqual([]);
    expect(h.reads).toEqual(["appearance.json", "bookmarks.json"]);

    // The card exposes exactly two actions: scan and export — no write-back /
    // one-click migration control (issue #476 acceptance: read-only first).
    const cardButtons = [...query("obsidian-config-check").querySelectorAll("button")].map((b) =>
      b.getAttribute("data-testid"),
    );
    expect(cardButtons).toEqual(["obsidian-config-check-run", "obsidian-config-check-export"]);
    expect(
      [...query("obsidian-config-check").querySelectorAll("button, a")].some((el) =>
        /migrat|apply|write|import/i.test(el.textContent ?? ""),
      ),
    ).toBe(false);
  });

  it("exports the Markdown report in the active UI locale", async () => {
    const h = fakeAdapter(SEED);
    await renderSection(h.adapter);
    await click("obsidian-config-check-run");
    await click("obsidian-config-check-export");

    expect(saveTextFile).toHaveBeenCalledTimes(1);
    const [content, opts] = saveTextFile.mock.calls[0] as [
      string,
      { suggestedName: string; filterName: string; extensions: string[] },
    ];
    expect(content.startsWith("# Obsidian config check report\n")).toBe(true);
    expect(content).toContain("- `bookmarks.json` — core/bookmarks.ts; rewrites: `items`; keeps unknown keys: `extraTop`");
    expect(content).toContain("## Ignored top-level keys\n\n- `app.json`\n- `core-plugins.json`\n- `hotkeys.json`");
    expect(opts).toEqual({
      suggestedName: "obsidian-config-report.md",
      filterName: "Markdown",
      extensions: ["md"],
    });

    await act(async () => {
      setLocale("zh");
    });
    await flush();
    await click("obsidian-config-check-export");
    expect(saveTextFile).toHaveBeenCalledTimes(2);
    const [zhContent] = saveTextFile.mock.calls[1] as [string, unknown];
    expect(zhContent.startsWith("# Obsidian 配置体检报告\n")).toBe(true);
    expect(zhContent).toContain("## 被忽略顶层键");
  });

  it("shows an empty state (and no export action) when the vault has no .obsidian config", async () => {
    const h = fakeAdapter({});
    await renderSection(h.adapter);
    await click("obsidian-config-check-run");

    expect(query("obsidian-config-check-empty").textContent).toContain(".obsidian");
    expect(maybe("obsidian-config-check-export")).toBeNull();
    expect(entryPaths()).toEqual([]);
    expect(h.writes).toEqual([]);
  });

  it("surfaces a scan failure instead of throwing into the settings modal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = {
      readConfig: async (): Promise<string | null> => null,
      listConfigDir: async (): Promise<ConfigDirEntry[]> => {
        throw new Error("EACCES: config dir unreadable");
      },
    };
    await renderSection(failing as never);
    await click("obsidian-config-check-run");

    expect(query("obsidian-config-check-error").textContent).toContain("EACCES: config dir unreadable");
    expect(maybe("obsidian-config-check-report")).toBeNull();
    warn.mockRestore();
  });
});
