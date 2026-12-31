// @vitest-environment jsdom
/**
 * Issue #386 — Settings → About snapshot controls: export JSON, section-scoped
 * import with schema validation + confirmation, and current-vault-only layout
 * reset with one-click rollback.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { workspaceStateKey } from "@core/workspaceKeys";
import { CURRENT_VAULT_WORKSPACE_SLOT, SNAPSHOT_FORMAT, SNAPSHOT_VERSION } from "@core/settingsSnapshot";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";
import { Store } from "@core/store";
import { SettingsModal } from "@features/settings/SettingsModal";

const { saveTextFile, confirmAction } = vi.hoisted(() => ({
  saveTextFile: vi.fn(async () => "saved" as "saved" | "cancelled"),
  confirmAction: vi.fn(async () => true),
}));
vi.mock("@core/export", () => ({ saveTextFile }));
vi.mock("@core/confirm", () => ({ confirmAction }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VAULT = "C:\\Users\\Alice\\Vault";
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let workspaceSet: ReturnType<typeof vi.fn>;

function query(testid: string): HTMLElement {
  const el = host?.querySelector(`[data-testid="${testid}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing ${testid}`);
  return el;
}

async function click(testid: string): Promise<void> {
  await act(async () => {
    query(testid).click();
    await Promise.resolve();
  });
}

async function renderAbout(): Promise<void> {
  clearSettingsSection();
  requestSettingsSection("about");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  workspaceSet = vi.fn();
  const app = {
    vault: { vaultName: "Vault", getVaultPath: () => VAULT },
    commands: { execute: vi.fn(async () => true) },
    workspace: { closeModal: vi.fn(), state: new Store({ theme: "system", fontSize: 16 }) },
    plugins: {
      revision: new Store(0),
      settingsSections: new Store([]),
      list: () => [],
      getIssues: () => [],
    },
    obsidianLoadReport: new Store([]),
    obsidianCss: {
      state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
    },
  } as never;
  // capture state.set without touching the app type
  (app as { workspace: { state: { set: (v: unknown) => void } } }).workspace.state.set = workspaceSet;
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SettingsModal)));
  });
}

async function chooseImportFile(text: string): Promise<void> {
  const input = host!.querySelector('input[type="file"]') as HTMLInputElement | null;
  expect(input).not.toBeNull();
  const file = new File([text], "snapshot.json", { type: "application/json" });
  Object.defineProperty(input!, "files", { value: [file], configurable: true });
  await act(async () => {
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("adkm.llm.secretIndex", '["openai"]');
  localStorage.setItem("adkm.backup", JSON.stringify({ dir: VAULT, dirToken: "grant-token" }));
  localStorage.setItem("geode.plugins.trusted.v1", JSON.stringify({ [VAULT]: true }));
  localStorage.setItem("geode.accentColor", "#000000");
  saveTextFile.mockClear();
  confirmAction.mockClear();
  confirmAction.mockResolvedValue(true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearSettingsSection();
  localStorage.clear();
});

describe("settings snapshot UI (#386)", () => {
  it("renders the three controls under About and exports a secret-free JSON", async () => {
    await renderAbout();
    expect(query("settings-snapshot-export")).toBeTruthy();
    expect(query("settings-snapshot-import")).toBeTruthy();
    expect(query("settings-snapshot-reset-layout")).toBeTruthy();

    await click("settings-snapshot-export");
    expect(saveTextFile).toHaveBeenCalledOnce();
    const [content, opts] = saveTextFile.mock.calls[0];
    expect(opts.suggestedName).toMatch(/\.json$/);
    expect(content).toContain('"geode.accentColor": "#000000"');
    expect(content).not.toContain("secretIndex");
    expect(content).not.toContain("grant-token");
    expect(content).not.toContain("Alice");
    expect(query("settings-snapshot-status").textContent).toBeTruthy();
  });

  it("rejects an invalid schema without changing settings or asking for confirmation", async () => {
    await renderAbout();
    await chooseImportFile("{broken");
    expect(query("settings-snapshot-error").textContent).toBeTruthy();
    expect(host?.querySelector('[data-testid="settings-snapshot-import-panel"]')).toBeNull();
    expect(confirmAction).not.toHaveBeenCalled();
    expect(localStorage.getItem("geode.accentColor")).toBe("#000000");
  });

  it("requires confirmation, applies only checked sections, and rolls back", async () => {
    await renderAbout();
    const incoming = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      exportedAt: "2026-01-01T00:00:00.000Z",
      sections: {
        appearance: { "geode.accentColor": "#ff00ff" },
        system: { "adkm.startupMode": "fresh" },
        workspace: {
          [CURRENT_VAULT_WORKSPACE_SLOT]: JSON.stringify({
            root: { kind: "leaf", id: "p1", tabs: [], activeTabId: null },
            activePaneId: "p1",
            leftPanel: "explorer",
            rightPanel: "none",
            leftSidebarOpen: true,
            rightSidebarOpen: false,
            leftWidth: 260,
            rightWidth: 260,
            modal: null,
            theme: "dark",
            fontSize: 16,
          }),
        },
      },
    };
    await chooseImportFile(JSON.stringify(incoming));
    expect(query("settings-snapshot-import-panel")).toBeTruthy();
    expect(query("settings-snapshot-section-appearance")).toBeTruthy();
    expect(query("settings-snapshot-section-system")).toBeTruthy();
    expect(query("settings-snapshot-section-workspace")).toBeTruthy();

    // uncheck every section except appearance
    for (const id of ["system", "workspace", "graph", "editor", "plugins"]) {
      const checkbox = query(`settings-snapshot-section-${id}`).querySelector("input");
      if (checkbox instanceof HTMLInputElement && checkbox.checked) {
        await act(async () => {
          checkbox.click();
        });
      }
    }
    await click("settings-snapshot-import-confirm");
    expect(confirmAction).toHaveBeenCalledOnce();
    expect(localStorage.getItem("geode.accentColor")).toBe("#ff00ff");
    expect(localStorage.getItem("adkm.startupMode")).toBeNull();
    expect(localStorage.getItem(workspaceStateKey(VAULT))).toBeNull();
    expect(localStorage.getItem("adkm.llm.secretIndex")).toBe('["openai"]');
    expect(localStorage.getItem("adkm.backup")).toContain("grant-token");

    await click("settings-snapshot-rollback");
    expect(localStorage.getItem("geode.accentColor")).toBe("#000000");
  });

  it("resets only the current vault layout on confirmation and supports rollback", async () => {
    await renderAbout();
    localStorage.setItem(workspaceStateKey(VAULT), JSON.stringify({
      root: { kind: "leaf", id: "p1", tabs: [], activeTabId: null },
      activePaneId: "p1", leftPanel: "explorer", rightPanel: "none",
      leftSidebarOpen: true, rightSidebarOpen: false, leftWidth: 260, rightWidth: 260,
      modal: null, theme: "dark", fontSize: 20,
    }));
    localStorage.setItem(workspaceStateKey("D:/Other"), JSON.stringify({ fontSize: 21 }));
    localStorage.setItem("geode.accentColor", "#123456");

    await click("settings-snapshot-reset-layout");
    expect(confirmAction).toHaveBeenCalledOnce();
    expect(localStorage.getItem(workspaceStateKey(VAULT))).toBeNull();
    expect(localStorage.getItem(workspaceStateKey("D:/Other"))).toContain('"fontSize":21');
    expect(localStorage.getItem("geode.accentColor")).toBe("#123456");
    expect(workspaceSet).toHaveBeenCalled();

    await click("settings-snapshot-rollback");
    expect(localStorage.getItem(workspaceStateKey(VAULT))).toContain('"fontSize":20');
  });
});
