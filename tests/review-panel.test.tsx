// @vitest-environment jsdom
/**
 * Issue #470 — ReviewPanel (left-sidebar review queue).
 *
 * Renders the due notes (`:review_due: <= today`) from the live metadata index,
 * opens a note on click, and writes the chosen rating back to the document
 * header / YAML through the shared write path so the row leaves the queue.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { MetadataIndex } from "@core/metadata";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { EventBus } from "@core/events";
import { DocumentManager } from "@core/documents";
import { Store } from "@core/store";
import {
  addDaysIso,
  REVIEW_DUE_FIELD_DEFAULT,
  REVIEW_MAX_PER_DAY_DEFAULT,
  reviewSettings,
  setReviewDueField,
  setReviewMaxPerDay,
  todayIso,
} from "@core/review";
import { ReviewPanel } from "@features/review/ReviewPanel";
import { ReviewSection } from "@features/settings/settingsSections/ReviewSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  setReviewDueField(REVIEW_DUE_FIELD_DEFAULT);
  setReviewMaxPerDay(REVIEW_MAX_PER_DAY_DEFAULT);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

const q = (testid: string): HTMLElement | null =>
  host?.querySelector(`[data-testid="${testid}"]`) ?? null;

const items = (): HTMLElement[] =>
  [...(host?.querySelectorAll<HTMLElement>('[data-testid="review-item"]') ?? [])];

async function mountPanel(seed: Record<string, string>, activeFile: string | null = null) {
  const adapter = new MemoryVaultAdapter(seed);
  const events = new EventBus();
  const vault = new Vault(adapter, events);
  await vault.load();
  const documents = new DocumentManager(vault, events);
  const metadata = new MetadataIndex(vault, events);
  await metadata.rebuildAll();
  const openFile = vi.fn();
  const app = {
    vault,
    documents,
    metadata,
    events,
    workspace: {
      state: new Store({ leftPanel: "explorer", rightPanel: "review" }),
      getActiveFile: () => activeFile,
      openFile,
      setRightPanel: vi.fn(),
    },
    commands: { register: () => () => {} },
    plugins: { isEnabled: () => true, revision: new Store(0) },
  } as never;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(AppContext.Provider, { value: app }, createElement(ReviewPanel)));
  });
  return { adapter, vault, metadata, openFile };
}

async function click(el: HTMLElement | null): Promise<void> {
  expect(el, "element to click").not.toBeNull();
  await act(async () => {
    el!.click();
  });
}

describe("ReviewPanel — due queue", () => {
  it("lists only notes due today or earlier and shows the three rating buttons", async () => {
    await mountPanel({
      "due.adoc": "= Due\n:review_due: 2020-01-01\n\nBody\n",
      "future.adoc": "= Future\n:review_due: 2099-01-01\n\nBody\n",
      "plain.md": "# Plain\n",
    });
    expect(q("review-panel")).not.toBeNull();
    const rows = items();
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("data-review-path")).toBe("due.adoc");
    expect(rows[0].textContent).toContain("due");
    expect(q("review-due-count")?.textContent).toContain("1");
    for (const rating of ["again", "tomorrow", "week"]) {
      expect(q(`review-rate-${rating}`), `button ${rating}`).not.toBeNull();
    }
  });

  it("shows the empty state when nothing is due", async () => {
    await mountPanel({ "future.adoc": "= Future\n:review_due: 2099-01-01\n\nBody\n" });
    expect(items()).toHaveLength(0);
    expect(q("review-empty")).not.toBeNull();
  });

  it("opens the note when its row is clicked", async () => {
    const h = await mountPanel({ "due.adoc": "= Due\n:review_due: 2020-01-01\n\nBody\n" });
    await click(q("review-item-open"));
    expect(h.openFile).toHaveBeenCalledExactlyOnceWith("due.adoc");
  });

  it("caps the listed rows at adkm.review.maxPerDay", async () => {
    setReviewMaxPerDay(2);
    await mountPanel({
      "a.adoc": "= A\n:review_due: 2020-01-01\n\nBody\n",
      "b.adoc": "= B\n:review_due: 2020-01-02\n\nBody\n",
      "c.adoc": "= C\n:review_due: 2020-01-03\n\nBody\n",
    });
    expect(items().map((el) => el.getAttribute("data-review-path"))).toEqual(["a.adoc", "b.adoc"]);
  });

  it("uses adkm.review.dueField to read and write (Obsidian SR-Due)", async () => {
    setReviewDueField("SR-Due");
    const h = await mountPanel({
      "sr.md": "---\nSR-Due: 2020-01-01\n---\n# SR\n",
      "other.md": "---\nreview_due: 2020-01-01\n---\n# Other\n",
    });
    expect(items().map((el) => el.getAttribute("data-review-path"))).toEqual(["sr.md"]);

    await click(q("review-rate-tomorrow"));
    await vi.waitFor(() => expect(items()).toHaveLength(0));
    const text = await h.adapter.readFile("sr.md");
    expect(text).toContain(`SR-Due: ${addDaysIso(todayIso(), 1)}`);
    expect(text).toContain("review_interval: 1");
  });
});

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ReviewSection — adkm.review settings UI", () => {
  it("commits dueField and maxPerDay on blur and rejects invalid field names", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(ReviewSection));
    });
    const dueInput = q("settings-review-due-field") as HTMLInputElement;
    const maxInput = q("settings-review-max-per-day") as HTMLInputElement;
    expect(dueInput.value).toBe("review_due");
    expect(maxInput.value).toBe("20");

    await act(async () => {
      dueInput.focus();
      setInputValue(dueInput, "SR-Due");
    });
    await act(async () => {
      dueInput.blur();
    });
    expect(reviewSettings.get().dueField).toBe("SR-Due");
    expect(localStorage.getItem("adkm.review.dueField")).toBe("SR-Due");

    await act(async () => {
      maxInput.focus();
      setInputValue(maxInput, "7");
    });
    await act(async () => {
      maxInput.blur();
    });
    expect(reviewSettings.get().maxPerDay).toBe(7);
    expect(localStorage.getItem("adkm.review.maxPerDay")).toBe("7");

    // invalid field name falls back to the default and the input shows it
    await act(async () => {
      dueInput.focus();
      setInputValue(dueInput, "bad name");
    });
    await act(async () => {
      dueInput.blur();
    });
    expect(reviewSettings.get().dueField).toBe("review_due");
    expect(dueInput.value).toBe("review_due");
  });
});

describe("ReviewPanel — rating write-back", () => {
  it("writes :review_due: + :review_interval: when a rating is clicked and drops the row", async () => {
    const h = await mountPanel({
      "due.adoc": "= Due\n:review_due: 2020-01-01\n:author: me\n\nBody\n",
    });
    expect(items()).toHaveLength(1);

    await click(q("review-rate-week"));
    await vi.waitFor(() => expect(items()).toHaveLength(0));
    expect(q("review-empty")).not.toBeNull();

    const text = await h.adapter.readFile("due.adoc");
    expect(text).toContain(`:review_due: ${addDaysIso(todayIso(), 7)}`);
    expect(text).toContain(":review_interval: 7");
    expect(text).toContain(":author: me");
    expect(text).toContain("Body");
    // the index refreshed, so the note is no longer due
    expect(h.metadata.getMetadata("due.adoc")?.adocAttributes?.review_due).toBe(
      addDaysIso(todayIso(), 7),
    );
  });

  it("keeps an 'again' note in today's queue (interval 0)", async () => {
    const h = await mountPanel({ "due.adoc": "= Due\n:review_due: 2020-01-01\n\nBody\n" });
    await click(q("review-rate-again"));
    await vi.waitFor(() =>
      expect(h.metadata.getMetadata("due.adoc")?.adocAttributes?.review_interval).toBe("0"),
    );
    const text = await h.adapter.readFile("due.adoc");
    expect(text).toContain(`:review_due: ${todayIso()}`);
    expect(items()).toHaveLength(1);
  });
});
