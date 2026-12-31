// @vitest-environment jsdom
/**
 * Issue #468 (①②③): preview abort must not show an error banner, cancelled CBZ
 * loads must revoke their blob URLs, and the slides overlay must stay keyboard
 * operable while trapping Tab inside the dialog.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Root } from "react-dom/client";

let root: Root;
let host: HTMLDivElement;
let mounted: boolean;
let act: typeof import("react").act;
let createElement: typeof import("react").createElement;
let origCreateObjectURL: unknown;
let origRevokeObjectURL: unknown;

const provider = {
  id: "test", label: "Test", baseUrl: "http://localhost/v1",
  model: "m", secretName: "", temperature: 0,
};
const workspaceState = {
  root: { kind: "leaf", tabs: [], activeTabId: null },
  activePaneId: "p",
};
const app = {
  workspace: {
    state: { get: () => workspaceState },
    lastActiveFile: { get: () => null },
    getActiveFile: () => "a.md",
    openModal: vi.fn(),
    closeModal: vi.fn(),
  },
  metadata: {
    getMetadata: () => undefined,
    resolveLink: (x: string) => x,
    resolveAttachment: (x: string) => x,
    resolveMarkdownLink: (x: string) => x,
  },
  documents: { get: () => ({ getText: () => "# One\n\n---\n\n# Two" }) },
  vault: {
    readCached: () => null,
    read: async () => "",
    readBinary: async () => new Uint8Array([1]),
  },
};

const t = (key: string, vars?: Record<string, unknown>) =>
  vars === undefined ? key : `${key} ${JSON.stringify(vars)}`;

let streamChatImpl: (opts: { signal?: AbortSignal; onDelta: (s: string) => void }) => Promise<void>;

async function unmount() {
  if (mounted) { await act(async () => { root.unmount(); }); mounted = false; }
}

async function click(el: Element | null) {
  expect(el).not.toBeNull();
  await act(async () => { (el as HTMLElement).click(); });
}

beforeEach(async () => {
  vi.resetModules();
  mounted = true;
  streamChatImpl = async ({ signal }) => {
    await new Promise<void>((resolve) => {
      if (signal?.aborted) { resolve(); return; }
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  };
  vi.doMock("@app/AppContext", () => ({ useApp: () => app }));
  vi.doMock("@core/i18n", () => ({ useI18n: () => t }));
  vi.doMock("@core/store", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@core/store")>()),
    useStore: (s: { get: () => unknown }) => s.get(),
  }));
  vi.doMock("@core/llm/store", async () => {
    const { Store } = await import("@core/store");
    return {
      llmProviders: new Store([provider]),
      activeLlmProviderId: new Store("test"),
      setActiveLlmProvider: vi.fn(),
      resolveActiveProvider: () => provider,
      isProviderUsable: () => true,
    };
  });
  vi.doMock("@core/llm/client", () => ({ streamChat: (opts: never) => streamChatImpl(opts) }));
  vi.doMock("@core/llm/request", () => ({ pendingLlmTurn: { get: () => null }, consumeLlmTurn: () => null }));
  vi.doMock("@core/llm/proofreadRunner", () => ({ startProofread: async () => ({ status: "no-note" }) }));
  vi.doMock("@core/llm/secrets", () => ({ usesOsCredentialStore: () => false }));
  vi.doMock("@core/embeds", () => ({ hydrateEmbeds: async () => {} }));
  vi.doMock("@core/markdown", () => ({
    renderMarkdownToHtml: () => "<p>slide</p>",
    mimeForPath: () => "image/png",
  }));
  vi.doMock("@core/appearance", () => ({ strictLineBreaks: { get: () => false } }));
  vi.doMock("@features/slides/slides", () => ({ splitSlides: () => ["one", "two"] }));
  const react = await import("react");
  act = react.act;
  createElement = react.createElement;
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
});

afterEach(async () => {
  await unmount();
  host.remove();
  for (const [key, desc] of [
    ["createObjectURL", origCreateObjectURL],
    ["revokeObjectURL", origRevokeObjectURL],
  ] as const) {
    if (desc) Object.defineProperty(URL, key, desc);
    else delete (URL as unknown as Record<string, unknown>)[key];
  }
  for (const path of [
    "@app/AppContext", "@core/i18n", "@core/store", "@core/llm/store", "@core/llm/client",
    "@core/llm/request", "@core/llm/proofreadRunner", "@core/llm/secrets", "@core/embeds",
    "@core/markdown", "@core/appearance", "@features/slides/slides", "jszip",
  ]) vi.doUnmock(path);
});

describe("AiPanel abort handling (#468 ①)", () => {
  async function typeAndSend() {
    const { AiPanel } = await import("@features/ai/AiPanel");
    await act(async () => { root.render(createElement(AiPanel)); });
    const input = host.querySelector<HTMLTextAreaElement>('[data-testid="ai-input"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "hello");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(host.querySelector('[data-testid="ai-send"]'));
  }

  it("does not show the error banner or leave an empty bubble when stopped", async () => {
    await typeAndSend();
    expect(host.querySelector('[data-testid="ai-stop"]')).not.toBeNull();
    await click(host.querySelector('[data-testid="ai-stop"]'));
    expect(host.querySelector('[data-testid="ai-error"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="ai-msg-assistant"]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-testid="ai-msg-user"]')).toHaveLength(1);
  });

  it("still shows a real (non-abort) stream failure", async () => {
    streamChatImpl = async () => { throw new Error("network down"); };
    await typeAndSend();
    expect(host.querySelector('[data-testid="ai-error"]')?.textContent).toContain("network down");
  });
});

describe("CbzPreview cancellation (#468 ②)", () => {
  it("revokes blob URLs created before cancellation", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    let seq = 0;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: () => { const url = `blob:cbz-${++seq}`; created.push(url); return url; },
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: (url: string) => { revoked.push(url); },
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const entry = (gate: Promise<void>) => ({ async: async () => { await gate; return new Uint8Array([1]); } });
    vi.doMock("jszip", () => ({
      default: {
        loadAsync: async () => ({
          files: { "1.png": { name: "1.png" }, "2.png": { name: "2.png" } },
          file: (name: string) => (name === "1.png" ? entry(Promise.resolve()) : entry(secondGate)),
        }),
      },
    }));
    const { CbzPreview } = await import("@features/attachment/CbzPreview");
    await act(async () => { root.render(createElement(CbzPreview, { path: "comic.cbz" })); });
    await vi.waitFor(() => expect(created).toHaveLength(1));
    await unmount();
    await act(async () => { releaseSecond(); });
    expect(revoked).toEqual([created[0]]);
    expect(created).toHaveLength(1);
  });
});

describe("SlidesOverlay keyboard navigation (#468 ③)", () => {
  async function renderSlides() {
    const { SlidesOverlay } = await import("@features/slides/SlidesOverlay");
    await act(async () => { root.render(createElement(SlidesOverlay)); });
    return host.querySelector<HTMLElement>('[data-testid="slides-overlay"]')!;
  }

  function key(target: Element, name: string, shiftKey = false) {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, shiftKey });
    target.dispatchEvent(event);
    return event;
  }

  it("lets Space activate a focused control instead of paging", async () => {
    const overlay = await renderSlides();
    const next = host.querySelector<HTMLButtonElement>('[data-testid="slides-next"]')!;
    next.focus();
    expect(key(next, " ").defaultPrevented).toBe(false);
    expect(host.querySelector('[data-testid="slides-counter"]')?.textContent).toContain('"current":1');
    // Space on the overlay itself still advances the deck.
    overlay.focus();
    let prevented = false;
    await act(async () => { prevented = key(overlay, " ").defaultPrevented; });
    expect(prevented).toBe(true);
    expect(host.querySelector('[data-testid="slides-counter"]')?.textContent).toContain('"current":2');
  });

  it("cycles Tab through overlay buttons and wraps at both ends", async () => {
    const overlay = await renderSlides();
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>(".slides-overlay button"));
    overlay.focus();
    expect(key(overlay, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0]!.focus();
    expect(key(buttons[0]!, "Tab").defaultPrevented).toBe(false);
    const last = buttons[buttons.length - 1]!;
    last.focus();
    expect(key(last, "Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0]!.focus();
    expect(key(buttons[0]!, "Tab", true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
  });
});
