// @vitest-environment jsdom
/**
 * Issue #382 — recent modifications / change-review panel.
 * Covers day grouping under Windows mtime precision, exclusions, per-vault
 * "since last opened" timestamp and the geode.recentFilesWindowDays setting.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { setExcludedFiles } from "@core/excludedFiles";
import { KNOWN_BUILTIN_PANELS, selectableRightPanels } from "@app/rightPanelRegistry";
import type { FileNode, FolderNode } from "@core/types";
import {
  beginRecentFilesSession,
  clockOf,
  collectRecentFiles,
  dayKeyOf,
  DAY_MS,
  DEFAULT_RECENT_WINDOW_DAYS,
  isRecentFilesPathIgnored,
  lastOpenedKey,
  normalizeMtime,
  readLastOpenedAt,
  RECENT_FILES_LAST_OPENED_PREFIX,
  RECENT_FILES_WINDOW_KEY,
  recentFilesMode,
  recentFilesWindowDays,
  resetRecentFilesSession,
  setRecentFilesMode,
  setRecentFilesWindowDays,
  writeLastOpenedAt,
} from "@core/recentFiles";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

const NOW = 1_700_000_000_000;

function file(path: string, mtime?: number): FileNode {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  return {
    kind: "file",
    path,
    name,
    basename: dot > 0 ? name.slice(0, dot) : name,
    extension: dot > 0 ? name.slice(dot + 1) : "",
    ...(mtime === undefined ? {} : { mtime }),
  };
}

function folder(path: string, children: Array<FileNode | FolderNode>): FolderNode {
  return { kind: "folder", path, name: path.split("/").pop() ?? path, children };
}

function tree(...files: Array<[string, number | undefined]>): FolderNode {
  return folder("", files.map(([p, m]) => file(p, m)));
}

beforeEach(() => {
  localStorage.clear();
  setExcludedFiles("");
  resetRecentFilesSession();
  setRecentFilesWindowDays(DEFAULT_RECENT_WINDOW_DAYS);
  setRecentFilesMode("recent");
});

describe("recent files day grouping (Windows mtime precision)", () => {
  it("normalizes fractional / coarse Windows mtimes and groups by local calendar day", () => {
    expect(normalizeMtime(1700000000123.7)).toBe(1700000000123);
    expect(normalizeMtime(1700000000000)).toBe(1700000000000);
    expect(normalizeMtime(0)).toBeNull();
    expect(normalizeMtime(Number.NaN)).toBeNull();
    expect(normalizeMtime(undefined)).toBeNull();

    // Two fractional-ms values at the same instant must yield the same day & clock.
    expect(dayKeyOf(1700000000123.7)).toBe(dayKeyOf(1700000000123.2));
    expect(clockOf(1700000000123.7)).toBe(clockOf(1700000000123.2));
  });

  it("splits day groups at local midnight even when timestamps are 1ms apart", () => {
    const d = new Date(NOW);
    const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    expect(dayKeyOf(midnight - 1)).not.toBe(dayKeyOf(midnight));
    const groups = collectRecentFiles(
      tree(["before.md", midnight - 1], ["after.md", midnight]),
      { mode: "recent", windowDays: 14, since: null, now: midnight + 1000 },
    );
    expect(groups.map((g) => g.dayKey)).toEqual([dayKeyOf(midnight), dayKeyOf(midnight - 1)]);
    expect(groups[0].entries.map((e) => e.path)).toEqual(["after.md"]);
    expect(groups[1].entries.map((e) => e.path)).toEqual(["before.md"]);
  });

  it("sorts identical coarse mtimes deterministically by path and groups by descending day", () => {
    const coarse = 1_699_999_000_000; // even second, as on FAT/exFAT
    const older = coarse - 2 * DAY_MS;
    const groups = collectRecentFiles(
      tree(["b.md", coarse], ["a.md", coarse], ["old.md", older], ["no-mtime.md", undefined]),
      { mode: "recent", windowDays: 14, since: null, now: NOW },
    );
    expect(groups).toHaveLength(2);
    expect(groups[0].entries.map((e) => e.path)).toEqual(["a.md", "b.md"]);
    expect(groups[0].entries.every((e) => e.dayKey === dayKeyOf(coarse))).toBe(true);
    expect(groups[1].entries.map((e) => e.path)).toEqual(["old.md"]);
  });

  it("does not mutate the tree", () => {
    const t = tree(["a.md", NOW - 1000]);
    const snapshot = JSON.stringify(t);
    collectRecentFiles(t, { mode: "recent", windowDays: 14, since: null, now: NOW });
    expect(JSON.stringify(t)).toBe(snapshot);
  });
});

describe("recent files exclusions", () => {
  it("ignores .trash, dot directories, backup dirs and excludedFiles patterns", () => {
    expect(isRecentFilesPathIgnored(".trash/old.md")).toBe(true);
    expect(isRecentFilesPathIgnored("Notes/.trash/old.md")).toBe(true);
    expect(isRecentFilesPathIgnored(".backup/snapshot.md")).toBe(true);
    expect(isRecentFilesPathIgnored("Backups/2026/old.adoc")).toBe(true);
    expect(isRecentFilesPathIgnored("backup/old.md")).toBe(true);
    expect(isRecentFilesPathIgnored("node_modules/pkg/readme.md")).toBe(true);
    expect(isRecentFilesPathIgnored("Notes/Welcome.md")).toBe(false);

    setExcludedFiles("Archive/\n{regex}^drafts/");
    expect(isRecentFilesPathIgnored("Archive/old.md")).toBe(true);
    expect(isRecentFilesPathIgnored("drafts/idea.adoc")).toBe(true);
    expect(isRecentFilesPathIgnored("Notes/Welcome.md")).toBe(false);

    const groups = collectRecentFiles(
      tree(
        ["Notes/Welcome.md", NOW - 1000],
        [".trash/deleted.md", NOW - 500],
        ["Backups/copy.md", NOW - 400],
        ["Archive/old.md", NOW - 300],
        ["image.png", NOW - 200],
      ),
      { mode: "recent", windowDays: 14, since: null, now: NOW },
    );
    expect(groups.flatMap((g) => g.entries.map((e) => e.path))).toEqual(["Notes/Welcome.md"]);
  });
});

describe("recent files modes and settings", () => {
  it("honours windowDays=0 as off in recent mode while since-last-open still works", () => {
    const t = tree(["recent.md", NOW - 1000], ["older.md", NOW - 3 * DAY_MS]);
    expect(collectRecentFiles(t, { mode: "recent", windowDays: 0, since: null, now: NOW })).toEqual([]);
    const sinceGroups = collectRecentFiles(t, {
      mode: "since-last-open",
      windowDays: 0,
      since: NOW - 2 * DAY_MS,
      now: NOW,
    });
    expect(sinceGroups.flatMap((g) => g.entries.map((e) => e.path))).toEqual(["recent.md"]);
    expect(collectRecentFiles(t, { mode: "since-last-open", windowDays: 14, since: null, now: NOW })).toEqual([]);
  });

  it("persists geode.recentFilesWindowDays with default 14 and 0=off", () => {
    expect(RECENT_FILES_WINDOW_KEY).toBe("geode.recentFilesWindowDays");
    expect(DEFAULT_RECENT_WINDOW_DAYS).toBe(14);
    expect(recentFilesWindowDays.get()).toBe(14);
    setRecentFilesWindowDays(0);
    expect(localStorage.getItem(RECENT_FILES_WINDOW_KEY)).toBe("0");
    expect(recentFilesWindowDays.get()).toBe(0);
    setRecentFilesWindowDays(30);
    expect(recentFilesWindowDays.get()).toBe(30);
    setRecentFilesWindowDays(-5);
    expect(recentFilesWindowDays.get()).toBe(0);
  });

  it("stores one last-opened timestamp per normalized vault path", () => {
    expect(lastOpenedKey("C:\\Vault\\")).toBe(lastOpenedKey("c:/vault"));
    expect(lastOpenedKey("C:/Vault")).not.toBe(lastOpenedKey("C:/Vault2"));
    expect(lastOpenedKey("C:/Vault").startsWith(RECENT_FILES_LAST_OPENED_PREFIX)).toBe(true);

    writeLastOpenedAt("C:\\Vault\\", NOW - DAY_MS);
    expect(readLastOpenedAt("c:/vault")).toBe(NOW - DAY_MS);
    expect(readLastOpenedAt("C:/Vault2")).toBeNull();

    // beginRecentFilesSession returns the previous timestamp and stamps the new open once.
    expect(beginRecentFilesSession("c:/vault", NOW)).toBe(NOW - DAY_MS);
    expect(readLastOpenedAt("C:/Vault\\")).toBe(NOW);
    expect(beginRecentFilesSession("C:/Vault", NOW + 60_000)).toBe(NOW - DAY_MS);
    expect(readLastOpenedAt("c:/vault")).toBe(NOW);
    expect(beginRecentFilesSession("C:/Vault2", NOW)).toBeNull();
    expect(readLastOpenedAt("C:/Vault2")).toBe(NOW);
  });

  it("persists the panel mode", () => {
    expect(recentFilesMode.get()).toBe("recent");
    setRecentFilesMode("since-last-open");
    expect(recentFilesMode.get()).toBe("since-last-open");
    expect(localStorage.getItem("geode.recentFilesMode")).toBe("since-last-open");
  });
});

describe("recent files panel registration", () => {
  it("is a shell-owned builtin right panel selectable in sidebar settings", () => {
    expect(KNOWN_BUILTIN_PANELS.has("recent")).toBe(true);
    expect(selectableRightPanels(() => true)).toContain("recent");
    const app = read("../src/app/App.tsx");
    expect(app).toMatch(/rightPanelAvailable\("recent"\)[\s\S]*?effectiveRight === "recent"/);
    expect(app).toMatch(/effectiveRight === "recent"[\s\S]*?<RecentFilesPanel \/>/);
  });
});
