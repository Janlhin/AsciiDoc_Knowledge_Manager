// @vitest-environment jsdom
/**
 * Issue #468 (④): vault-wide async reads/writes must surface failures in their
 * own UI error state instead of producing unhandled promise rejections.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import { Store } from "@core/store";

let root: Root;
let host: HTMLDivElement;
let mounted: boolean;
let act: typeof import("react").act;
let createElement: typeof import("react").createElement;

const t = (key: string, vars?: Record<string, unknown>) =>
  vars === undefined ? key : `${key} ${JSON.stringify(vars)}`;

let renamePropertyImpl: (...args: unknown[]) => Promise<{ filesChanged: number; skipped: string[] }>;
let renameTagImpl: (...args: unknown[]) => Promise<{ filesChanged: number; skipped: string[] }>;
let listSnapshotsImpl: (...args: unknown[]) => Promise<Array<{ ts: number; content: string }>>;
let createImpl: (...args: unknown[]) => Promise<void>;

const app = {
  vault: {
    create: (...args: unknown[]) => createImpl(...args),
    uniquePath: () => "Untitled.md",
    getVaultPath: () => null,
    adapter: { getVaultPath: () => null },
  },
  workspace: {
    getActiveFile: () => "a.md",
    closeModal: vi.fn(),
    state: { get: () => ({ root: { kind: "leaf", tabs: [], activeTabId: null }, activePaneId: "p" }) },
    lastActiveFile: { get: () => null },
    splitActivePane: vi.fn(),
    openFile: vi.fn(),
    setLeftPanel: vi.fn(),
    requestRevealInExplorer: vi.fn(),
    requestExplorerFileAction: vi.fn(),
  },
  commands: { register: (def: { id: string; callback: () => void }) => def },
  metadata: {
    revision: new Store(0),
    getAll: () => [{ path: "a.md", frontmatter: { fields: { status: "draft" } } }],
    /* Issue #379: AllPropertiesPanel aggregates via getPropertyFields(path)
       (YAML frontmatter fields for `.md`, `:attr:` header fields for `.adoc`). */
    getPropertyFields: (path: string) =>
      path === "a.md" ? { status: "draft" } : undefined,
    getTagMap: () => new Map([["alpha", new Set(["a.md"])]]),
    getMetadata: () => undefined,
  },
  documents: { get: () => undefined },
};

async function unmount() {
  if (mounted) { await act(async () => { root.unmount(); }); mounted = false; }
}

beforeEach(async () => {
  vi.resetModules();
  mounted = true;
  renamePropertyImpl = async () => ({ filesChanged: 1, skipped: [] });
  renameTagImpl = async () => ({ filesChanged: 1, skipped: [] });
  listSnapshotsImpl = async () => [];
  createImpl = async () => {};
  vi.doMock("@app/AppContext", () => ({ useApp: () => app, type: undefined }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => t, t }));
  vi.doMock("@core/propertyRewrite", () => ({ renamePropertyAcrossVault: (...a: unknown[]) => renamePropertyImpl(...a) }));
  vi.doMock("@core/tagRewrite", () => ({
    renameTagAcrossVault: (...a: unknown[]) => renameTagImpl(...a),
    isValidTagName: () => true,
  }));
  vi.doMock("@core/backup/snapshots", () => ({
    snapshotsRevision: new Store(0),
    listSnapshots: (...a: unknown[]) => listSnapshotsImpl(...a),
    restoreSnapshot: async () => {},
  }));
  vi.doMock("@core/vault", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@core/vault")>()),
    isTauri: () => false,
    toAbsolutePath: (root: string, p: string) => `${root}/${p}`,
  }));
  vi.doMock("@core/reveal", () => ({ revealInSystem: async () => {}, openInDefaultApp: async () => {} }));
  vi.doMock("@core/newNote", () => ({ resolveNewNoteExtension: () => "md" }));
  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await unmount();
  host.remove();
  vi.unstubAllGlobals();
  for (const path of [
    "@app/AppContext", "@core/i18n", "@core/propertyRewrite", "@core/tagRewrite",
    "@core/backup/snapshots", "@core/vault", "@core/reveal", "@core/newNote",
  ]) vi.doUnmock(path);
});

describe("async error surfacing (#468 ④)", () => {
  it("AllPropertiesPanel shows rename failures in ap-result", async () => {
    renamePropertyImpl = async () => { throw new Error("disk write denied"); };
    const { AllPropertiesPanel } = await import("@features/allproperties/AllPropertiesPanel");
    await act(async () => { root.render(createElement(AllPropertiesPanel)); });
    vi.stubGlobal("prompt", () => "newKey");
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="ap-row-status"]')
        ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="ap-rename"]')?.click();
    });
    expect(host.querySelector('[data-testid="ap-result"]')?.textContent).toContain("disk write denied");
  });

  it("TagsPanel shows rename failures in tags-result", async () => {
    renameTagImpl = async () => { throw new Error("tag write failed"); };
    const { TagsPanel } = await import("@features/tags/TagsPanel");
    await act(async () => { root.render(createElement(TagsPanel)); });
    vi.stubGlobal("prompt", () => "beta");
    const row = host.querySelector<HTMLElement>('[data-testid="tag-row-alpha"]')!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="tag-rename"]')?.click();
    });
    expect(host.querySelector('[data-testid="tags-result"]')?.textContent).toContain("tag write failed");
  });

  it("RecoveryModal shows snapshot listing failures", async () => {
    listSnapshotsImpl = async () => { throw new Error("snapshot index corrupt"); };
    const { RecoveryModal } = await import("@features/recovery/RecoveryModal");
    await act(async () => { root.render(createElement(RecoveryModal)); });
    expect(host.querySelector('[data-testid="recovery-error"]')?.textContent).toContain("snapshot index corrupt");
    expect(host.querySelector('[data-testid="recovery-empty"]')).toBeNull();
  });

  it("explorer new-note-in-new-pane command surfaces creation failures via notice", async () => {
    createImpl = async () => { throw new Error("cannot create note"); };
    const { registerExplorerCommands } = await import("@features/explorer/explorerCommands");
    const regs = registerExplorerCommands(app as never);
    const cmd = regs.find((r) => "id" in r && r.id === "file-explorer:new-file-in-new-pane") as
      | { callback: () => void }
      | undefined;
    expect(cmd).toBeDefined();
    await act(async () => { cmd!.callback(); });
    expect(document.querySelector('[data-testid="command-notice"]')?.textContent).toBe("cannot create note");
  });
});
