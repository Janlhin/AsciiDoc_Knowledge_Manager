// @vitest-environment jsdom
/**
 * Issue #481 — read-later list reusing the bookmarks `_extra` state bits.
 *
 * The read-later group lives inside Obsidian's `.obsidian/bookmarks.json`
 * (`group` titled 稍后阅读); "read" is the per-item `readAt` field, which the
 * parser keeps in `_extra` and the serializer re-spreads onto the wire object.
 * These tests pin: format fidelity (unknown top-level keys + unknown item
 * fields survive), group reuse/dedupe, `markReadAt` → `_extra.readAt`, and a
 * full write → re-init round-trip.
 */
import { describe, expect, it, vi } from "vitest";
import {
  bookmarks,
  isMarkedRead,
  isReadLaterGroup,
  READ_LATER_GROUP_TITLE,
} from "@core/bookmarks";
import type { BookmarkItem, GroupBookmark } from "@core/bookmarks";
import type { Vault } from "@core/vault";

interface WireItem {
  type?: string;
  path?: string;
  subpath?: string;
  title?: string;
  ctime?: number;
  readAt?: number;
  customField?: string;
  items?: WireItem[];
  [k: string]: unknown;
}

interface WireRoot {
  items: WireItem[];
  [k: string]: unknown;
}

function makeVault(initial: string | null = null) {
  const config = new Map<string, string>();
  if (initial !== null) config.set("bookmarks.json", initial);
  const writeConfig = vi.fn(async (key: string, content: string): Promise<void> => {
    config.set(key, content);
  });
  const readConfig = vi.fn(async (key: string): Promise<string | null> => config.get(key) ?? null);
  const vault = { isOpen: true, adapter: { readConfig, writeConfig } } as unknown as Vault;
  const raw = (): string => config.get("bookmarks.json") ?? "";
  const written = (): WireRoot => JSON.parse(raw()) as WireRoot;
  return { vault, config, writeConfig, raw, written };
}

function readLaterGroup(): GroupBookmark | undefined {
  const found = bookmarks.items.get().find((i) => isReadLaterGroup(i));
  return found && found.type === "group" ? found : undefined;
}

const ORIGINAL = JSON.stringify(
  {
    items: [
      { type: "file", path: "obsidian.md", ctime: 1, readAt: 5, customField: "keep" },
      {
        type: "group",
        title: "Other",
        ctime: 2,
        items: [{ type: "file", path: "x.md", ctime: 3 }],
      },
    ],
    extraTop: "keep",
  },
  null,
  2,
);

describe("bookmarks read-later store (issue #481)", () => {
  it("exposes the 稍后阅读 group title and state helpers", () => {
    expect(READ_LATER_GROUP_TITLE).toBe("稍后阅读");
    const group: BookmarkItem = {
      type: "group",
      title: READ_LATER_GROUP_TITLE,
      items: [],
      ctime: 1,
    };
    expect(isReadLaterGroup(group)).toBe(true);
    expect(isReadLaterGroup({ type: "group", title: "Other", items: [] })).toBe(false);
    expect(isReadLaterGroup({ type: "file", path: "a.md", title: READ_LATER_GROUP_TITLE })).toBe(
      false,
    );
    expect(isMarkedRead({ type: "file", path: "a.md", _extra: { readAt: 10 } })).toBe(true);
    expect(isMarkedRead({ type: "file", path: "a.md", _extra: { readAt: "10" } })).toBe(false);
    expect(isMarkedRead({ type: "file", path: "a.md" })).toBe(false);
  });

  it("creates the read-later group and keeps the Obsidian bookmarks.json format intact", async () => {
    const h = makeVault(ORIGINAL);
    await bookmarks.init(h.vault);

    await bookmarks.addToReadLater({ type: "file", path: "note.md", ctime: 100 });

    const items = bookmarks.items.get();
    expect(items).toHaveLength(3);
    const group = readLaterGroup();
    expect(group).toMatchObject({
      type: "group",
      title: READ_LATER_GROUP_TITLE,
      items: [{ type: "file", path: "note.md", ctime: 100 }],
    });

    const wire = h.written();
    // unknown top-level key + unknown item fields preserved verbatim
    expect(wire.extraTop).toBe("keep");
    expect(wire.items[0]).toEqual({
      type: "file",
      path: "obsidian.md",
      ctime: 1,
      readAt: 5,
      customField: "keep",
    });
    expect(wire.items[1]).toEqual({
      type: "group",
      title: "Other",
      ctime: 2,
      items: [{ type: "file", path: "x.md", ctime: 3 }],
    });
    expect(wire.items[2]).toEqual({
      type: "group",
      title: READ_LATER_GROUP_TITLE,
      ctime: expect.any(Number),
      items: [{ type: "file", path: "note.md", ctime: 100 }],
    });
    // the internal `_extra` carrier never leaks onto the wire
    expect(h.raw()).not.toContain('"_extra"');

    // round-trip: re-init puts unknown fields back into `_extra`
    await bookmarks.init(h.vault);
    const parsedFirst = bookmarks.items.get()[0];
    expect(parsedFirst?._extra).toEqual({ readAt: 5, customField: "keep" });
    expect(isMarkedRead(parsedFirst!)).toBe(true);
    expect(readLaterGroup()?.items).toEqual([{ type: "file", path: "note.md", ctime: 100 }]);
  });

  it("reuses an existing 稍后阅读 group and dedupes by target, refreshing ctime", async () => {
    const h = makeVault(null);
    await bookmarks.init(h.vault);

    await bookmarks.addToReadLater({ type: "file", path: "a.md", ctime: 100 });
    await bookmarks.addToReadLater({ type: "file", path: "b.md", ctime: 200 });
    await bookmarks.addToReadLater({ type: "file", path: "a.md", ctime: 300 });

    const groups = bookmarks.items.get().filter((i) => i.type === "group");
    expect(groups).toHaveLength(1);
    const group = readLaterGroup();
    expect(group?.items.map((i) => (i.type === "file" ? `${i.path}@${i.ctime}` : i.type))).toEqual([
      "a.md@300",
      "b.md@200",
    ]);
    expect(h.written().items.filter((i) => i.type === "group")).toHaveLength(1);
  });

  it("markReadAt writes _extra.readAt onto the wire item and survives a round-trip", async () => {
    const h = makeVault(
      JSON.stringify({
        items: [
          {
            type: "group",
            title: READ_LATER_GROUP_TITLE,
            ctime: 1,
            items: [
              { type: "file", path: "a.md", ctime: 100 },
              { type: "file", path: "b.md", ctime: 200 },
            ],
          },
        ],
      }),
    );
    await bookmarks.init(h.vault);

    await bookmarks.markReadAt([0, 0], 12345);

    const group = readLaterGroup()!;
    expect(group.items[0]?._extra).toEqual({ readAt: 12345 });
    expect(isMarkedRead(group.items[0]!)).toBe(true);
    expect(group.items[1]?._extra).toBeUndefined();
    expect(isMarkedRead(group.items[1]!)).toBe(false);

    const wire = h.written();
    expect(wire.items[0]?.items?.[0]).toEqual({
      type: "file",
      path: "a.md",
      ctime: 100,
      readAt: 12345,
    });
    expect(wire.items[0]?.items?.[1]).toEqual({ type: "file", path: "b.md", ctime: 200 });
    expect(h.raw()).not.toContain('"_extra"');

    // round-trip: readAt comes back as the `_extra` state bit
    await bookmarks.init(h.vault);
    const after = readLaterGroup()!;
    expect(after.items[0]?._extra).toEqual({ readAt: 12345 });
    expect(isMarkedRead(after.items[0]!)).toBe(true);
    expect(isMarkedRead(after.items[1]!)).toBe(false);
  });

  it("markReadAt merges with existing _extra fields and defaults readAt to now", async () => {
    const h = makeVault(
      JSON.stringify({
        items: [
          {
            type: "group",
            title: READ_LATER_GROUP_TITLE,
            ctime: 1,
            items: [{ type: "file", path: "a.md", ctime: 100, customField: "keep" }],
          },
        ],
      }),
    );
    await bookmarks.init(h.vault);

    const before = Date.now();
    await bookmarks.markReadAt([0, 0]);
    const after = Date.now();

    const item = readLaterGroup()!.items[0]!;
    expect(item._extra?.customField).toBe("keep");
    expect(typeof item._extra?.readAt).toBe("number");
    const readAt = item._extra?.readAt as number;
    expect(readAt).toBeGreaterThanOrEqual(before);
    expect(readAt).toBeLessThanOrEqual(after);

    const wireItem = h.written().items[0]?.items?.[0];
    expect(wireItem).toEqual({
      type: "file",
      path: "a.md",
      ctime: 100,
      customField: "keep",
      readAt,
    });
  });

  it("re-adding a read item returns it to unread (clears readAt) with a fresh ctime", async () => {
    const h = makeVault(
      JSON.stringify({
        items: [
          {
            type: "group",
            title: READ_LATER_GROUP_TITLE,
            ctime: 1,
            items: [{ type: "file", path: "a.md", ctime: 100, readAt: 500, customField: "keep" }],
          },
        ],
      }),
    );
    await bookmarks.init(h.vault);
    expect(isMarkedRead(readLaterGroup()!.items[0]!)).toBe(true);

    await bookmarks.addToReadLater({ type: "file", path: "a.md", ctime: 900 });

    const group = readLaterGroup()!;
    expect(group.items).toHaveLength(1);
    expect(group.items[0]).toEqual({
      type: "file",
      path: "a.md",
      ctime: 900,
      _extra: { customField: "keep" },
    });
    expect(isMarkedRead(group.items[0]!)).toBe(false);
    const wireItem = h.written().items[0]?.items?.[0];
    expect(wireItem).toEqual({ type: "file", path: "a.md", ctime: 900, customField: "keep" });
    expect("readAt" in (wireItem ?? {})).toBe(false);
  });

  it("adds heading entries with their subpath and dedupes by path + subpath", async () => {
    const h = makeVault(null);
    await bookmarks.init(h.vault);

    await bookmarks.addToReadLater({
      type: "heading",
      path: "doc.md",
      subpath: "#Intro",
      ctime: 50,
    });
    await bookmarks.addToReadLater({
      type: "heading",
      path: "doc.md",
      subpath: "#Details",
      ctime: 60,
    });
    await bookmarks.addToReadLater({
      type: "heading",
      path: "doc.md",
      subpath: "#Intro",
      ctime: 70,
    });

    const group = readLaterGroup()!;
    expect(group.items).toEqual([
      { type: "heading", path: "doc.md", subpath: "#Intro", ctime: 70 },
      { type: "heading", path: "doc.md", subpath: "#Details", ctime: 60 },
    ]);
    expect(h.written().items[0]).toEqual({
      type: "group",
      title: READ_LATER_GROUP_TITLE,
      ctime: expect.any(Number),
      items: [
        { type: "heading", path: "doc.md", subpath: "#Intro", ctime: 70 },
        { type: "heading", path: "doc.md", subpath: "#Details", ctime: 60 },
      ],
    });
  });
});
