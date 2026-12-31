// @vitest-environment jsdom
/**
 * Issue #419 — a transient `.obsidian/bookmarks.json` read failure must never
 * leave the in-memory bookmarks empty with writes enabled: the next add would
 * overwrite Obsidian's bookmarks with just the new item.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookmarks } from "@core/bookmarks";
import type { Vault } from "@core/vault";

const ORIGINAL = JSON.stringify(
  {
    items: [{ type: "file", path: "obsidian.md", ctime: 1 }],
    extraTop: "keep",
  },
  null,
  2,
);

function makeVault(initial: string | null = ORIGINAL) {
  const config = new Map<string, string>();
  if (initial !== null) config.set("bookmarks.json", initial);
  let failRead = false;
  const readConfig = vi.fn(async (key: string): Promise<string | null> => {
    if (failRead) throw new Error("transient EACCES");
    return config.get(key) ?? null;
  });
  const writeConfig = vi.fn(async (key: string, content: string): Promise<void> => {
    config.set(key, content);
  });
  const adapter = { readConfig, writeConfig };
  const vault = { isOpen: true, adapter } as unknown as Vault;
  return {
    vault,
    config,
    readConfig,
    writeConfig,
    setFailRead: (v: boolean) => {
      failRead = v;
    },
  };
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("bookmarks read-failure protection (issue #419)", () => {
  it("preserves in-memory bookmarks and blocks writes after a transient readConfig failure", async () => {
    const h = makeVault();
    // Successful first init establishes the in-memory state from Obsidian's file.
    await bookmarks.init(h.vault);
    expect(bookmarks.items.get()).toEqual([{ type: "file", path: "obsidian.md", ctime: 1 }]);

    // Transient read failure on re-init (permissions / temporarily unreachable).
    h.setFailRead(true);
    await bookmarks.init(h.vault);
    h.setFailRead(false); // failure was transient; a later read would now succeed

    expect(bookmarks.items.get()).toEqual([{ type: "file", path: "obsidian.md", ctime: 1 }]);

    await bookmarks.add({ type: "file", path: "new.md", ctime: 2 });
    await bookmarks.toggleFile("another.md");
    await bookmarks.removeAt([0]);

    expect(h.writeConfig).not.toHaveBeenCalled();
    expect(h.config.get("bookmarks.json")).toBe(ORIGINAL);
  });

  it("does not overwrite Obsidian's bookmarks.json when the first init read fails", async () => {
    const h = makeVault();
    h.setFailRead(true);
    await bookmarks.init(h.vault);
    h.setFailRead(false);

    await bookmarks.add({ type: "file", path: "new.md", ctime: 2 });
    await bookmarks.toggleFile("another.md");

    expect(h.writeConfig).not.toHaveBeenCalled();
    expect(h.config.get("bookmarks.json")).toBe(ORIGINAL);
  });

  it("allows persistence again once a subsequent full read succeeds", async () => {
    const h = makeVault();
    h.setFailRead(true);
    await bookmarks.init(h.vault);
    h.setFailRead(false);

    await bookmarks.init(h.vault);
    expect(bookmarks.items.get()).toEqual([{ type: "file", path: "obsidian.md", ctime: 1 }]);

    await bookmarks.add({ type: "file", path: "new.md", ctime: 2 });
    const written = JSON.parse(h.config.get("bookmarks.json") ?? "{}") as {
      items: { path: string }[];
      extraTop?: string;
    };
    expect(written.items.map((i) => i.path)).toEqual(["obsidian.md", "new.md"]);
    expect(written.extraTop).toBe("keep");
  });

  it("keeps writes blocked when init read malformed JSON", async () => {
    const h = makeVault("{not valid json");
    await bookmarks.init(h.vault);
    await bookmarks.add({ type: "file", path: "new.md", ctime: 2 });
    expect(h.writeConfig).not.toHaveBeenCalled();
    expect(h.config.get("bookmarks.json")).toBe("{not valid json");
  });

  it("allows writes on a healthy vault with no bookmarks.json yet", async () => {
    const h = makeVault(null);
    await bookmarks.init(h.vault);
    await bookmarks.add({ type: "file", path: "first.md", ctime: 2 });
    const written = JSON.parse(h.config.get("bookmarks.json") ?? "{}") as {
      items: { path: string }[];
    };
    expect(written.items.map((i) => i.path)).toEqual(["first.md"]);
  });
});
