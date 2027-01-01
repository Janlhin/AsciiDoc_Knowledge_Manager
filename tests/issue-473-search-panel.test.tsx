// @vitest-environment jsdom
/**
 * Issue #473 — search panel wiring for link-aware operators.
 *
 * Pins the acceptance criteria at the UI level:
 * - FTS "Full text" mode cannot evaluate xref:/backlink:/orphan: → the panel
 *   degrades to substring results and shows a notice;
 * - result rows show the reference context sentence and clicking it opens the
 *   file that owns the reference and reveals the link span (`requestReveal`);
 * - `orphan:` results still count the matched note.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext, type GeodeApp } from "@app/AppContext";
import { EventBus } from "@core/events";
import { setLocale } from "@core/i18n";
import { MetadataIndex } from "@core/metadata";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { SearchPanel } from "@features/search/SearchPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CITE = "notes/citing.adoc";
const CITE_TEXT = "See xref:10%20Standard/Rule.adoc[Rule] for details.";
const SEED: Record<string, string> = {
  "10 Standard/Rule.adoc": "= Rule\n\nBody.\n",
  [CITE]: `= Citing\n\n${CITE_TEXT}\n`,
  "notes/isolated.adoc": ":tags: tag/xxx\n\n= Isolated\n\nNo refs.\n",
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function renderPanel(searchMode: "substring" | "index") {
  localStorage.setItem("geode.searchMode", searchMode);
  const events = new EventBus();
  const vault = new Vault(new MemoryVaultAdapter(SEED), events);
  await vault.refreshTree();
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  const openFile = vi.fn();
  const requestReveal = vi.fn();
  const app = {
    vault,
    metadata,
    workspace: {
      searchRequest: new Store<string | null>(null),
      searchTagToggle: new Store<string | null>(null),
      currentSearchQuery: new Store(""),
      openFile,
      requestReveal,
    },
  } as unknown as GeodeApp;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(SearchPanel)));
  });
  return { openFile, requestReveal };
}

async function type(query: string): Promise<void> {
  const input = host!.querySelector('[data-testid="search-input"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const byTestId = (id: string) => host!.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  localStorage.clear();
});

describe("#473 search panel: link-aware operators", () => {
  it("index mode degrades to substring for xref: with a notice; context line jumps to the xref", async () => {
    const { openFile, requestReveal } = await renderPanel("index");
    await type('xref:"10 standard/rule.adoc"');

    await waitFor(() => byTestId("search-link-context") !== null);
    expect(byTestId("search-index-fallback")?.textContent).toContain("substring");
    const results = host!.querySelectorAll('[data-testid="search-result"]');
    expect(results).toHaveLength(1);
    expect(byTestId("search-result")?.textContent).toContain("citing");

    const line = byTestId("search-link-context") as HTMLElement;
    expect(line.textContent).toBe(CITE_TEXT);
    expect(line.title).toContain("reference line");

    await act(async () => {
      line.click();
    });
    const content = SEED[CITE];
    const from = content.indexOf("xref:");
    expect(openFile).toHaveBeenCalledWith(CITE);
    expect(requestReveal).toHaveBeenCalledWith(CITE, from, from + "xref:10%20Standard/Rule.adoc[Rule]".length);
  });

  it("backlink: lists the cited note with the citing note's context and jumps to the citing line", async () => {
    const { openFile, requestReveal } = await renderPanel("substring");
    await type('backlink:"citing.adoc"');

    await waitFor(() => byTestId("search-link-context") !== null);
    expect(byTestId("search-index-fallback")).toBeNull();
    const results = host!.querySelectorAll('[data-testid="search-result"]');
    expect(results).toHaveLength(1);
    expect(results[0].textContent).toContain("Rule");

    const line = byTestId("search-link-context") as HTMLElement;
    expect(line.textContent).toBe(CITE_TEXT);
    await act(async () => {
      line.click();
    });
    const content = SEED[CITE];
    const from = content.indexOf("xref:");
    expect(openFile).toHaveBeenCalledWith(CITE);
    expect(requestReveal).toHaveBeenCalledWith(CITE, from, from + "xref:10%20Standard/Rule.adoc[Rule]".length);
  });

  it("orphan:tag/xxx lists the untagged-by-inbound note and counts it as a result", async () => {
    await renderPanel("substring");
    await type("orphan:tag/xxx");

    await waitFor(() => byTestId("search-result") !== null);
    const results = host!.querySelectorAll('[data-testid="search-result"]');
    expect(results).toHaveLength(1);
    expect(results[0].textContent).toContain("isolated");
    expect(byTestId("search-link-context")).toBeNull();
    expect(host!.querySelector(".search-meta")?.textContent).toContain("1 result");
  });
});
