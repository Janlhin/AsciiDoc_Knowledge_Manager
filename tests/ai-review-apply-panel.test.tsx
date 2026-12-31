// @vitest-environment jsdom
/**
 * Issue #478 — AI proofread findings in the panel: "preview changes" opens a
 * line-level diff with "apply this" / "apply all", the default
 * `adkm.ai.applyRequireDiff` keeps every apply behind that confirmation, the
 * setting off adds a direct per-finding shortcut, legacy free-text findings are
 * view-only, and a failed write surfaces the automatic rollback.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";
import type { GeodeApp } from "@app/AppContext";
import { listSnapshots } from "@core/backup/snapshots";
import { DocumentManager } from "@core/documents";
import { EventBus } from "@core/events";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault } from "@core/vault";

const PATH = "Notes/Alpha.md";
const NOTE = [
  "# Alpha",
  "",
  "First paragraph, with a halfwidth comma, inside Chinese text.",
  "",
  "## Section",
  "",
  "正文,这里有半角逗号。",
  "另一行,也有半角逗号。",
].join("\n");

let replyText = "";
let root: Root;
let host: HTMLDivElement;
let act: typeof import("react").act;
let createElement: typeof import("react").createElement;

function replyWith(issues: unknown[]): string {
  return ["总评：有几处标点问题。", "", "```json", JSON.stringify({ summary: "标点", issues }), "```"].join("\n");
}

const STRUCTURED = [
  { line: 7, category: "punctuation", severity: "warning", message: "半角逗号", suggestion: "改成全角", original: ",", replacement: "，" },
  { line: 8, category: "punctuation", severity: "warning", message: "半角逗号", suggestion: "改成全角", original: ",", replacement: "，" },
];

interface Env {
  app: GeodeApp;
  adapter: MemoryVaultAdapter;
  vault: Vault;
  documents: DocumentManager;
}

async function makeEnv(): Promise<Env> {
  const events = new EventBus();
  const adapter = new MemoryVaultAdapter({ [PATH]: NOTE });
  const vault = new Vault(adapter, events);
  await vault.load();
  const documents = new DocumentManager(vault, events);
  const workspaceState = { root: { kind: "leaf", tabs: [], activeTabId: null }, activePaneId: "p" };
  const app = {
    vault,
    documents,
    events,
    metadata: { getMetadata: () => undefined },
    workspace: {
      state: new Store(workspaceState),
      lastActiveFile: new Store<string | null>(PATH),
      getActiveFile: () => null,
      openFile: vi.fn(),
      revealTarget: new Store(null),
      openModal: vi.fn(),
      closeModal: vi.fn(),
      setRightPanel: vi.fn(),
    },
  } as unknown as GeodeApp;
  return { app, adapter, vault, documents };
}

async function click(el: Element | null) {
  expect(el, "click target missing").not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

async function flush() {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

vi.doMock("@core/llm/client", () => ({
  streamChat: async (opts: { onDelta: (delta: string) => void }) => {
    opts.onDelta(replyText);
  },
}));

vi.doMock("@core/llm/secrets", () => ({ usesOsCredentialStore: () => false }));

vi.doMock("@core/llm/store", async () => {
  const { Store: StoreClass } = await import("@core/store");
  const provider = { id: "test", label: "Test", baseUrl: "http://localhost/v1", model: "m", secretName: "", temperature: 0 };
  return {
    llmProviders: new StoreClass([provider]),
    activeLlmProviderId: new StoreClass("test"),
    setActiveLlmProvider: vi.fn(),
    resolveActiveProvider: () => provider,
    isProviderUsable: () => true,
  };
});

vi.doMock("@core/llm/proofreadRunner", async () => {
  const { requestLlmTurn } = await import("@core/llm/request");
  return {
    startProofread: async () => {
      requestLlmTurn({
        display: "proofread Notes/Alpha.md",
        messages: [{ role: "user", content: "proofread" }],
        proofread: { path: PATH, content: NOTE, truncated: false },
      });
      return { status: "started", path: PATH, findings: 0, truncated: false };
    },
  };
});

beforeEach(async () => {
  localStorage.clear();
  replyText = "";
  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  const { setApplyRequireDiff } = await import("@core/llm/applySettings");
  setApplyRequireDiff(true);
  const { consumeLlmTurn } = await import("@core/llm/request");
  consumeLlmTurn();
});

async function mount(env: Env) {
  const { AiPanel } = await import("@features/ai/AiPanel");
  const { AppContext } = await import("@app/AppContext");
  await act(async () => {
    root.render(createElement(AppContext.Provider, { value: env.app }, createElement(AiPanel)));
  });
}

async function runProofread() {
  await click(host.querySelector('[data-testid="ai-proofread"]'));
  await flush();
  await flush();
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="ai-proofread-result"]')).not.toBeNull();
  });
}

describe("#478 AiPanel — preview diff, apply this, apply all", () => {
  it("requires the diff confirmation by default and applies a single finding + the rest from it", async () => {
    replyText = replyWith(STRUCTURED);
    const env = await makeEnv();
    await mount(env);
    await runProofread();

    expect(host.querySelectorAll('[data-testid="ai-proofread-issue"]')).toHaveLength(2);
    // Default adkm.ai.applyRequireDiff = true: no direct apply button on the list.
    expect(host.querySelectorAll('[data-testid="ai-proofread-apply-direct"]')).toHaveLength(0);
    expect(host.querySelector('[data-testid="ai-proofread-diff"]')).toBeNull();

    // "Preview changes" opens the line-level diff (old line vs replaced line).
    await click(host.querySelectorAll('[data-testid="ai-proofread-preview"]')[0]);
    expect(host.querySelector('[data-testid="ai-proofread-diff"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="ai-proofread-diff-old"]')?.textContent).toContain("正文,这里有半角逗号。");
    expect(host.querySelector('[data-testid="ai-proofread-diff-new"]')?.textContent).toContain("正文，这里有半角逗号。");
    expect(host.querySelector('[data-testid="ai-proofread-apply-one"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="ai-proofread-apply-all"]')).not.toBeNull();

    // Apply this one.
    await click(host.querySelector('[data-testid="ai-proofread-apply-one"]'));
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-testid="ai-proofread-applied"]')).toHaveLength(1);
    });
    let disk = await env.vault.read(PATH);
    expect(disk).toBe(NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。"));
    expect(await listSnapshots(env.vault, PATH)).toHaveLength(1);
    expect((await listSnapshots(env.vault, PATH))[0].content).toBe(NOTE);
    expect(host.querySelector('[data-testid="ai-proofread-diff-applied"]')).not.toBeNull();

    // Apply all remaining findings from the still-open preview.
    await click(host.querySelector('[data-testid="ai-proofread-apply-all"]'));
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-testid="ai-proofread-applied"]')).toHaveLength(2);
    });
    disk = await env.vault.read(PATH);
    expect(disk).toBe(
      NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。")
        .replace("另一行,也有半角逗号。", "另一行，也有半角逗号。"),
    );
    // One snapshot per apply operation, each holding the pre-apply content.
    const snaps = await listSnapshots(env.vault, PATH);
    expect(snaps).toHaveLength(2);
    expect(snaps[1].content).toBe(NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。"));
    const notice = host.querySelector('[data-testid="ai-proofread-apply-notice"]')?.textContent ?? "";
    expect(notice).toContain("snapshot");
  });

  it("adds a direct per-finding apply shortcut when adkm.ai.applyRequireDiff is off", async () => {
    const { setApplyRequireDiff } = await import("@core/llm/applySettings");
    setApplyRequireDiff(false);
    replyText = replyWith([STRUCTURED[0]]);
    const env = await makeEnv();
    await mount(env);
    await runProofread();

    const direct = host.querySelectorAll('[data-testid="ai-proofread-apply-direct"]');
    expect(direct).toHaveLength(1);
    await click(direct[0]);
    await vi.waitFor(() => {
      expect(host.querySelectorAll('[data-testid="ai-proofread-applied"]')).toHaveLength(1);
    });
    expect(await env.vault.read(PATH)).toBe(NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。"));
    expect(await listSnapshots(env.vault, PATH)).toHaveLength(1);
  });

  it("keeps legacy free-text findings view-only (no apply buttons, blocked reason shown)", async () => {
    replyText = replyWith([
      { line: 7, category: "punctuation", severity: "warning", message: "半角逗号", suggestion: "改成全角" },
    ]);
    const env = await makeEnv();
    await mount(env);
    await runProofread();

    await click(host.querySelector('[data-testid="ai-proofread-preview"]'));
    expect(host.querySelector('[data-testid="ai-proofread-diff-old"]')?.textContent).toContain("正文,这里有半角逗号。");
    expect(host.querySelector('[data-testid="ai-proofread-diff-new"]')).toBeNull();
    expect(host.querySelector('[data-testid="ai-proofread-diff-blocked"]')?.textContent).toContain("original");
    expect(host.querySelector('[data-testid="ai-proofread-apply-one"]')).toBeNull();
    expect(host.querySelector('[data-testid="ai-proofread-apply-all"]')).toBeNull();
    expect(await env.vault.read(PATH)).toBe(NOTE);
  });

  it("surfaces the automatic rollback in the panel when the write fails", async () => {
    replyText = replyWith([STRUCTURED[0]]);
    const env = await makeEnv();
    const originalWrite = env.adapter.writeFile.bind(env.adapter);
    let calls = 0;
    env.adapter.writeFile = async (p, content) => {
      calls++;
      if (calls === 1) {
        await originalWrite(p, content);
        throw new Error("disk full");
      }
      await originalWrite(p, content);
    };
    await mount(env);
    await runProofread();
    await click(host.querySelector('[data-testid="ai-proofread-preview"]'));
    await click(host.querySelector('[data-testid="ai-proofread-apply-one"]'));
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="ai-proofread-apply-notice"]')?.textContent).toContain("rolled back");
    });
    expect(host.querySelectorAll('[data-testid="ai-proofread-applied"]')).toHaveLength(0);
    expect(await env.adapter.readFile(PATH)).toBe(NOTE);
    expect(calls).toBe(2);
  });
});

describe("#478 settings UI — the applyRequireDiff switch is registered and searchable", () => {
  it("renders the toggle in the AI settings section and indexes it for search", async () => {
    const { SETTING_ROW_INDEX } = await import("@features/settings/settingsSearch");
    const row = SETTING_ROW_INDEX.find((r) => r.targetTestId === "settings-ai-apply-require-diff");
    expect(row, "applyRequireDiff toggle must be in the settings search index").toBeDefined();
    expect(row?.sectionId).toBe("ai");
    const source = readFileSync(
      join(process.cwd(), "src/features/settings/settingsSections/AiAndAuditSections.tsx"),
      "utf8",
    );
    expect(source).toContain('data-testid="settings-ai-apply-require-diff"');
  });
});
