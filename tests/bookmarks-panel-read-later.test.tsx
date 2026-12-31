// @vitest-environment jsdom
/**
 * Issue #481 — BookmarksPanel read-later rendering.
 *
 * Inside the 稍后阅读 group: unread entries sort by added time (ctime) desc and
 * carry a 「已读」 button that writes `_extra.readAt`; read entries follow with a
 * read marker. Other groups / top-level bookmarks are untouched.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookmarks } from "@core/bookmarks";
import { setLocale } from "@core/i18n";
import type { Vault } from "@core/vault";

const mock = vi.hoisted(() => ({ app: null as unknown }));
vi.mock("@app/AppContext", () => ({ useApp: () => mock.app }));
import { BookmarksPanel } from "@features/bookmarks/BookmarksPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeVault(initial: string) {
  const config = new Map<string, string>([["bookmarks.json", initial]]);
  const writeConfig = vi.fn(async (key: string, content: string): Promise<void> => {
    config.set(key, content);
  });
  const readConfig = vi.fn(async (key: string): Promise<string | null> => config.get(key) ?? null);
  const vault = { isOpen: true, adapter: { readConfig, writeConfig } } as unknown as Vault;
  const raw = (): string => config.get("bookmarks.json") ?? "";
  const written = () => JSON.parse(raw()) as { items: Array<Record<string, unknown>> };
  return { vault, raw, written };
}

const SEED = JSON.stringify(
  {
    items: [
      {
        type: "group",
        title: "稍后阅读",
        ctime: 1,
        items: [
          { type: "file", path: "old.md", ctime: 100 },
          { type: "file", path: "new.md", ctime: 300 },
          { type: "file", path: "mid.md", ctime: 200, readAt: 250 },
        ],
      },
      {
        type: "group",
        title: "其他",
        ctime: 5,
        items: [{ type: "file", path: "other.md", ctime: 400 }],
      },
      { type: "file", path: "top.md", ctime: 50 },
    ],
  },
  null,
  2,
);

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function renderPanel(): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<BookmarksPanel />);
  });
}

function names(): string[] {
  return Array.from(host!.querySelectorAll(".bookmark-name")).map((n) => n.textContent ?? "");
}

function markReadButtons(): HTMLButtonElement[] {
  return Array.from(host!.querySelectorAll('[data-testid="bookmark-mark-read"]'));
}

beforeEach(() => {
  localStorage.clear();
  setLocale("zh");
  mock.app = {
    workspace: {
      openFile: vi.fn(),
      setLeftPanel: vi.fn(),
      openGraph: vi.fn(),
      requestSearch: vi.fn(),
      requestReveal: vi.fn(),
    },
    metadata: { resolveSubpath: vi.fn(() => null) },
    plugins: { isEnabled: vi.fn(() => true) },
  };
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

describe("BookmarksPanel read-later list (issue #481)", () => {
  it("shows unread read-later entries by added time desc, then read ones, scoped to the group", async () => {
    const h = makeVault(SEED);
    await bookmarks.init(h.vault);
    await renderPanel();

    expect(names()).toEqual(["稍后阅读", "new", "old", "mid", "其他", "other", "top"]);

    // only the two unread read-later entries get a 「已读」 button
    const buttons = markReadButtons();
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.textContent)).toEqual(["已读", "已读"]);
    const rows = Array.from(host!.querySelectorAll('[data-testid="bookmark-item"]'));
    const byName = (label: string) =>
      rows.find((r) => r.querySelector(".bookmark-name")?.textContent === label);
    expect(byName("mid")?.classList.contains("is-read")).toBe(true);
    expect(byName("mid")?.querySelector('[data-testid="bookmark-mark-read"]')).toBeNull();
    expect(byName("new")?.classList.contains("is-read")).toBe(false);
    expect(byName("other")?.querySelector('[data-testid="bookmark-mark-read"]')).toBeNull();
    expect(byName("top")?.querySelector('[data-testid="bookmark-mark-read"]')).toBeNull();
  });

  it("clicking 已读 writes _extra.readAt and re-sorts the entry into the read section", async () => {
    const h = makeVault(SEED);
    await bookmarks.init(h.vault);
    await renderPanel();

    // first button belongs to "new" (newest unread)
    await act(async () => {
      markReadButtons()[0]!.click();
    });

    const group = bookmarks.items.get().find((i) => i.type === "group" && i.title === "稍后阅读");
    if (!group || group.type !== "group") throw new Error("read-later group missing");
    const marked = group.items.find((i) => i.type === "file" && i.path === "new.md");
    expect(typeof marked?._extra?.readAt).toBe("number");
    expect(marked?._extra?.readAt).toBeGreaterThan(0);
    // the other entries are untouched
    expect(group.items.find((i) => i.type === "file" && i.path === "old.md")?._extra).toBeUndefined();

    // persisted wire shape: readAt is a plain field, never an `_extra` carrier
    await vi.waitFor(() => {
      const wire = h.written();
      const wireGroup = wire.items[0] as { items?: Array<Record<string, unknown>> };
      const wireNew = wireGroup.items?.find((i) => i.path === "new.md");
      expect(typeof wireNew?.readAt).toBe("number");
    });
    expect(h.raw()).not.toContain('"_extra"');

    // "new" now sits in the read section (after remaining unread "old")
    expect(names()).toEqual(["稍后阅读", "old", "new", "mid", "其他", "other", "top"]);
    expect(markReadButtons()).toHaveLength(1);
  });
});
