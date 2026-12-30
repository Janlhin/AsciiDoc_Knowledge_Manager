/**
 * Regression coverage for `resolveLeftPanel` branch order:
 * compat > bookmarks > matching enabled panel > search > explorer > null.
 * Stale or unknown persisted panel ids fall back to search before explorer.
 */
import { describe, expect, it } from "vitest";
import { resolveLeftPanel, type ResolvedLeftPanel } from "@features/explorer/explorerPanel";

describe("resolveLeftPanel — fixed degradation order", () => {
  it("always prefers a matching compat panel contribution", () => {
    for (const persisted of ["compat:view", "bookmarks", "search", "explorer", "stale-id"]) {
      for (const explorerEnabled of [true, false]) {
        for (const searchEnabled of [true, false]) {
          expect(resolveLeftPanel(persisted, "obsidian:view:recent", explorerEnabled, searchEnabled))
            .toBe("compat");
        }
      }
    }
  });

  it("keeps bookmarks independent of search/explorer enabled flags", () => {
    expect(resolveLeftPanel("bookmarks", null, true, true)).toBe("bookmarks");
    expect(resolveLeftPanel("bookmarks", null, false, true)).toBe("bookmarks");
    expect(resolveLeftPanel("bookmarks", null, true, false)).toBe("bookmarks");
    expect(resolveLeftPanel("bookmarks", null, false, false)).toBe("bookmarks");
  });

  it("only mounts a persisted search or explorer panel while its plugin is enabled", () => {
    expect(resolveLeftPanel("search", null, true, true)).toBe("search");
    expect(resolveLeftPanel("search", null, false, true)).toBe("search");
    expect(resolveLeftPanel("search", null, true, false)).toBe("explorer");
    expect(resolveLeftPanel("search", null, false, false)).toBeNull();

    expect(resolveLeftPanel("explorer", null, true, true)).toBe("explorer");
    expect(resolveLeftPanel("explorer", null, true, false)).toBe("explorer");
    expect(resolveLeftPanel("explorer", null, false, true)).toBe("search");
    expect(resolveLeftPanel("explorer", null, false, false)).toBeNull();
  });

  it("falls back to search before explorer for stale or unknown ids, then null", () => {
    for (const persisted of ["stale-id", "unknown-panel", ""]) {
      expect(resolveLeftPanel(persisted, null, true, true)).toBe("search");
      expect(resolveLeftPanel(persisted, null, false, true)).toBe("search");
      expect(resolveLeftPanel(persisted, null, true, false)).toBe("explorer");
      expect(resolveLeftPanel(persisted, null, false, false)).toBeNull();
    }
  });

  it("locks the complete persisted x enabled matrix", () => {
    const expected = (
      persisted: string,
      explorerEnabled: boolean,
      searchEnabled: boolean,
    ): ResolvedLeftPanel => {
      if (persisted === "bookmarks") return "bookmarks";
      if (persisted === "search" && searchEnabled) return "search";
      if (persisted === "explorer" && explorerEnabled) return "explorer";
      if (searchEnabled) return "search";
      if (explorerEnabled) return "explorer";
      return null;
    };

    for (const persisted of ["bookmarks", "search", "explorer", "stale-id", ""]) {
      for (const explorerEnabled of [true, false]) {
        for (const searchEnabled of [true, false]) {
          expect(resolveLeftPanel(persisted, null, explorerEnabled, searchEnabled)).toBe(
            expected(persisted, explorerEnabled, searchEnabled),
          );
        }
      }
    }
  });
});
