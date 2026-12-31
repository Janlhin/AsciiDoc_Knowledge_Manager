// @vitest-environment jsdom
/**
 * Issue #472 — SearchPanel UI wiring: per-row checkboxes, Shift range
 * selection, the batch toolbar (tag / property / move / export — no delete),
 * the double confirmation above `adkm.search.confirmBatchSize`, and the
 * per-file success/failure summary.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentManager } from "@core/documents";
import { EventBus } from "@core/events";
import { setLocale } from "@core/i18n";
import { MetadataIndex } from "@core/metadata";
import { Store } from "@core/store";
import { setSearchConfirmBatchSize } from "@core/searchBulkSettings";
import { MemoryVaultAdapter, Vault } from "@core/vault";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
import { SearchPanel } from "../src/features/search/SearchPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let confirmMock: ReturnType<typeof vi.fn>;

async function makeApp(seed: Record<string, string>) {
  const events = new EventBus();
  const adapter = new MemoryVaultAdapter(seed);
  const vault = new Vault(adapter, events);
  await vault.load();
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  const documents = new DocumentManager(vault, events);
  const app = {
    vault,
    metadata,
    documents,
    events,
    workspace: {
      searchRequest: new Store<string | null>(null),
      searchTagToggle: new Store<string | null>(null),
      currentSearchQuery: new Store<string>(""),
      openFile: vi.fn(),
    },
  };
  return { app, vault };
}

function setNativeValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function renderPanel(app: unknown): Promise<void> {
  mock.app = app;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<SearchPanel />);
  });
}

async function search(text: string): Promise<void> {
  const input = host!.querySelector('[data-testid="search-input"]') as HTMLInputElement;
  await act(async () => {
    setNativeValue(input, text);
  });
  // 250ms debounce + async scan
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });
}

function boxes(): HTMLInputElement[] {
  return [...host!.querySelectorAll('[data-testid="search-select-box"]')] as HTMLInputElement[];
}

function q<T extends Element = HTMLElement>(testId: string): T | null {
  return host!.querySelector<T>(`[data-testid="${testId}"]`);
}

beforeEach(() => {
  localStorage.clear();
  setLocale("en");
  setSearchConfirmBatchSize(10);
  confirmMock = vi.fn(() => true);
  window.confirm = confirmMock as unknown as typeof window.confirm;
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  setSearchConfirmBatchSize(10);
});

describe("#472 SearchPanel multi-select + bulk actions", () => {
  it("shows checkboxes, Shift range selection and the four batch actions (no delete)", async () => {
    const { app } = await makeApp({
      "a.md": "needle one\n",
      "b.md": "needle two\n",
      "c.md": "needle three\n",
    });
    await renderPanel(app);
    await search("needle");
    expect(host!.querySelectorAll('[data-testid="search-result"]')).toHaveLength(3);
    expect(boxes()).toHaveLength(3);
    expect(q("search-batch-bar")).toBeNull();

    await act(async () => {
      boxes()[0].click(); // toggle first
    });
    expect(q("search-batch-bar")).not.toBeNull();
    expect(q("search-batch-count")?.textContent).toBe("1 selected");
    for (const id of ["search-batch-tag", "search-batch-property", "search-batch-move", "search-batch-export"]) {
      expect(q(id), id).not.toBeNull();
    }
    // no batch delete anywhere in the toolbar
    const bar = q("search-batch-bar")!;
    expect(bar.textContent?.toLowerCase()).not.toContain("delete");
    expect(bar.querySelector('[data-testid*="delete"]')).toBeNull();

    // Shift-click the third row → inclusive range a..c selected (3)
    await act(async () => {
      boxes()[2].dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
      );
    });
    expect(q("search-batch-count")?.textContent).toBe("3 selected");

    // clear selection hides the batch bar
    await act(async () => {
      q<HTMLButtonElement>("search-batch-clear")!.click();
    });
    expect(q("search-batch-bar")).toBeNull();
  });

  it("confirms once, applies a tag to every selected file and shows a per-file summary", async () => {
    const { app, vault } = await makeApp({
      "a.md": "needle one\n",
      "b.md": "needle two\n",
      "c.md": "needle three\n",
    });
    await renderPanel(app);
    await search("needle");
    await act(async () => {
      boxes()[0].click();
      boxes()[2].dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
      );
    });
    expect(q("search-batch-count")?.textContent).toBe("3 selected");

    await act(async () => {
      q<HTMLButtonElement>("search-batch-tag")!.click();
    });
    const tagInput = q<HTMLInputElement>("search-batch-tag-input")!;
    await act(async () => {
      setNativeValue(tagInput, "project");
    });
    await act(async () => {
      q<HTMLButtonElement>("search-batch-apply")!.click();
      await new Promise((r) => setTimeout(r, 80));
    });

    expect(confirmMock).toHaveBeenCalledTimes(1); // 3 ≤ threshold 10 → single confirm
    const rows = [...host!.querySelectorAll('[data-testid="search-batch-result"]')];
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.getAttribute("data-ok") === "1")).toBe(true);
    expect(q("search-batch-summary-title")?.textContent).toBe("3 succeeded, 0 failed");
    for (const p of ["a.md", "b.md", "c.md"]) {
      expect(await vault.readFresh(p)).toContain("project");
    }
  });

  it("requires a second confirmation when the selection exceeds adkm.search.confirmBatchSize", async () => {
    setSearchConfirmBatchSize(2);
    const { app, vault } = await makeApp({
      "a.md": "needle one\n",
      "b.md": "needle two\n",
      "c.md": "needle three\n",
    });
    await renderPanel(app);
    await search("needle");
    await act(async () => {
      boxes()[0].click();
      boxes()[2].dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
      );
    });
    await act(async () => {
      q<HTMLButtonElement>("search-batch-tag")!.click();
    });
    await act(async () => {
      setNativeValue(q<HTMLInputElement>("search-batch-tag-input")!, "large");
    });
    await act(async () => {
      q<HTMLButtonElement>("search-batch-apply")!.click();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(confirmMock).toHaveBeenCalledTimes(2); // first confirm + over-threshold confirm
    expect(await vault.readFresh("a.md")).toContain("large");

    // declining the second confirm performs no write
    confirmMock.mockImplementation((msg?: string) => msg === undefined || !String(msg).includes("threshold"));
    await act(async () => {
      boxes()[0].click(); // selection still has 3 paths → re-select all again below
      boxes()[2].dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true }),
      );
    });
    await act(async () => {
      q<HTMLButtonElement>("search-batch-tag")!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      setNativeValue(q<HTMLInputElement>("search-batch-tag-input")!, "declined");
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      q<HTMLButtonElement>("search-batch-apply")!.click();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(confirmMock).toHaveBeenCalledTimes(4); // two more confirms, second declined
    expect(await vault.readFresh("a.md")).not.toContain("declined");
  });
});
