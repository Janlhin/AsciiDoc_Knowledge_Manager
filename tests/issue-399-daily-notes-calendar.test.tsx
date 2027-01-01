// @vitest-environment jsdom
/**
 * Issue #399 — configurable daily-note extension (.md / .adoc) + sidebar
 * daily calendar (monthly heatmap, writing streak, click-to-open, "on this day").
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { Icon } from "@app/icons";
import {
  KNOWN_BUILTIN_PANELS,
  RIGHT_PANEL_PLUGIN,
  isPanelAvailable,
  resolveRightPanel,
} from "@app/rightPanelRegistry";
import { CommandRegistry } from "@core/commands";
import {
  addDays,
  dailyNoteExtension,
  dailyNotePath,
  dailyNotePathByDate,
  dailyWritingStreak,
  dateKey,
  isDailyNotePath,
  monthGrid,
  onThisDay,
  openOrCreateDailyNote,
  parseDailyStamp,
  setDailyNoteExtension,
  setDailyNoteFolder,
  setDailyNoteFormat,
  setDailyNoteTemplate,
} from "@core/dailyNote";
import { EventBus } from "@core/events";
import { setLocale, t } from "@core/i18n";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import type { Workspace } from "@core/workspace";
import { DailyCalendarPanel } from "@features/dailyNotes/DailyCalendarPanel";
import { dailyNotePlugin } from "../src/plugins/daily-note";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function makeVault(files: Record<string, string> = {}): Promise<Vault> {
  const vault = new Vault(new MemoryVaultAdapter(files), new EventBus());
  await vault.load();
  return vault;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  setLocale("zh");
  setDailyNoteFolder("Daily Notes");
  setDailyNoteFormat("YYYY-MM-DD");
  setDailyNoteTemplate("");
  setDailyNoteExtension(".md");
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

describe("geode.dailyNoteExtension setting (#399)", () => {
  it("defaults to .md on a fresh install and keeps Obsidian compat .md behaviour", async () => {
    localStorage.clear();
    vi.resetModules();
    const fresh = await import("@core/dailyNote");
    expect(fresh.dailyNoteExtension.get()).toBe(".md");
    expect(localStorage.getItem("geode.dailyNoteExtension")).toBeNull();
    const day = new Date(2026, 5, 14);
    expect(fresh.dailyNotePath(day)).toBe("Daily Notes/2026-06-14.md");
    expect(fresh.parseDailyStamp("Daily Notes/2026-06-14.md")?.getDate()).toBe(14);
    expect(fresh.parseDailyStamp("Daily Notes/2026-06-14.adoc")).toBeNull();
    expect(fresh.isDailyNotePath("Daily Notes/2026-06-14.md")).toBe(true);
    expect(fresh.isDailyNotePath("Daily Notes/2026-06-14.adoc")).toBe(false);
  });

  it("branches path, parse, isDailyNotePath and template reading on .adoc", async () => {
    setDailyNoteExtension(".adoc");
    expect(localStorage.getItem("geode.dailyNoteExtension")).toBe(".adoc");
    const day = new Date(2026, 5, 14);
    expect(dailyNoteExtension.get()).toBe(".adoc");
    expect(dailyNotePath(day)).toBe("Daily Notes/2026-06-14.adoc");
    expect(parseDailyStamp("Daily Notes/2026-06-14.adoc")?.getDate()).toBe(14);
    expect(parseDailyStamp("Daily Notes/2026-06-14.md")).toBeNull();
    expect(isDailyNotePath("Daily Notes/2026-06-14.adoc")).toBe(true);
    expect(isDailyNotePath("Daily Notes/2026-06-14.md")).toBe(false);
    expect(isDailyNotePath("Archive/2026-06-14.adoc")).toBe(false);
    expect(isDailyNotePath("Daily Notes/2026-13-40.adoc")).toBe(false);

    const vault = await makeVault({
      "templates/daily.adoc": "= {{title}}\n\nDate: {{date}}\n",
      "templates/daily.md": "# {{title}}\n",
    });
    const workspace = { openFile: vi.fn() } as unknown as Workspace;
    setDailyNoteTemplate("templates/daily");
    await openOrCreateDailyNote(vault, workspace, day);
    expect(await vault.read("Daily Notes/2026-06-14.adoc")).toBe(
      "= 2026-06-14\n\nDate: 2026-06-14\n",
    );
    expect(workspace.openFile).toHaveBeenCalledWith("Daily Notes/2026-06-14.adoc");

    // Explicit extension in the template setting wins.
    const mdVault = await makeVault({ "templates/daily.md": "# MD {{title}}\n" });
    setDailyNoteTemplate("templates/daily.md");
    await openOrCreateDailyNote(mdVault, workspace, new Date(2026, 5, 15));
    expect(await mdVault.read("Daily Notes/2026-06-15.adoc")).toBe("# MD 2026-06-15\n");
  });

  it("uses an AsciiDoc heading when no template exists and opens legacy .md notes without duplicating", async () => {
    setDailyNoteExtension(".adoc");
    const vault = await makeVault({ "Daily Notes/2026-05-01.md": "# legacy\n" });
    const workspace = { openFile: vi.fn() } as unknown as Workspace;
    await openOrCreateDailyNote(vault, workspace, new Date(2026, 5, 14));
    expect(await vault.read("Daily Notes/2026-06-14.adoc")).toBe("= 2026-06-14\n\n");

    await openOrCreateDailyNote(vault, workspace, new Date(2026, 4, 1));
    expect(workspace.openFile).toHaveBeenLastCalledWith("Daily Notes/2026-05-01.md");
    expect(vault.fileExists("Daily Notes/2026-05-01.adoc")).toBe(false);
  });
});

describe("relative daily-note navigation (#399)", () => {
  it("uses active .adoc stamp for next/prev day and ignores legacy .md as nav base", async () => {
    setDailyNoteExtension(".adoc");
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12, 0, 0));
    const vault = await makeVault({
      "Daily Notes/2026-06-14.adoc": "= 2026-06-14\n",
      "Daily Notes/2026-06-14.md": "# legacy\n",
    });
    let active: string | null = "Daily Notes/2026-06-14.adoc";
    const workspace = {
      getActiveFile: () => active,
      openFile: vi.fn(),
    } as unknown as Workspace;
    const commands = new CommandRegistry();
    dailyNotePlugin.onload({
      vault,
      workspace,
      commands,
    } as unknown as Parameters<typeof dailyNotePlugin.onload>[0]);

    const next = commands.list().find((c) => c.id === "daily-note:next-day");
    const prev = commands.list().find((c) => c.id === "daily-note:prev-day");
    expect(next).toBeDefined();
    expect(prev).toBeDefined();
    await act(async () => { next?.callback(); });
    expect(workspace.openFile).toHaveBeenLastCalledWith("Daily Notes/2026-06-15.adoc");
    await act(async () => { prev?.callback(); });
    expect(workspace.openFile).toHaveBeenLastCalledWith("Daily Notes/2026-06-13.adoc");

    active = "Daily Notes/2026-06-14.md";
    await act(async () => { next?.callback(); });
    // Active .md is not a daily note under .adoc config → base falls back to today.
    expect(workspace.openFile).toHaveBeenLastCalledWith("Daily Notes/2027-01-01.adoc");
  });
});

describe("calendar pure helpers (#399)", () => {
  it("builds a 6x7 Sunday-start month grid and canonical local date keys", () => {
    const grid = monthGrid(2026, 11);
    expect(grid).toHaveLength(6);
    expect(grid.every((w) => w.length === 7)).toBe(true);
    expect(grid[0][0].getDay()).toBe(0);
    expect(dateKey(new Date(2026, 11, 31))).toBe("2026-12-31");
    expect(dateKey(addDays(new Date(2026, 11, 31), 1))).toBe("2027-01-01");
  });

  it("indexes existing daily notes by date (configured ext wins over legacy .md)", () => {
    setDailyNoteExtension(".adoc");
    const byDate = dailyNotePathByDate([
      { path: "Daily Notes/2026-05-01.md" },
      { path: "Daily Notes/2026-05-02.adoc" },
      { path: "Daily Notes/2026-05-02.md" },
      { path: "Other/2026-05-03.adoc" },
      { path: "Daily Notes/2026-13-40.adoc" },
    ]);
    expect(byDate.get("2026-05-01")).toBe("Daily Notes/2026-05-01.md");
    expect(byDate.get("2026-05-02")).toBe("Daily Notes/2026-05-02.adoc");
    expect(byDate.has("2026-05-03")).toBe(false);
    expect(byDate.has("2026-13-40")).toBe(false);
  });

  it("counts consecutive writing days, allowing an unwritten today", () => {
    const today = new Date(2026, 11, 31);
    expect(dailyWritingStreak(today, new Set(["2026-12-29", "2026-12-30", "2026-12-31"]))).toBe(3);
    expect(dailyWritingStreak(today, new Set(["2026-12-29", "2026-12-30"]))).toBe(2);
    expect(dailyWritingStreak(today, new Set(["2026-12-29"]))).toBe(0);
    expect(dailyWritingStreak(today, new Set())).toBe(0);
  });

  it("finds prior-year notes on the same month/day for 那年今日", () => {
    const today = new Date(2026, 11, 31);
    const byDate = new Map([
      ["2025-12-31", "Daily Notes/2025-12-31.md"],
      ["2024-12-31", "Daily Notes/2024-12-31.md"],
      ["2026-12-30", "Daily Notes/2026-12-30.md"],
      ["2023-01-01", "Daily Notes/2023-01-01.md"],
    ]);
    expect(onThisDay(today, byDate)).toEqual([
      { date: new Date(2025, 11, 31), path: "Daily Notes/2025-12-31.md", yearsAgo: 1 },
      { date: new Date(2024, 11, 31), path: "Daily Notes/2024-12-31.md", yearsAgo: 2 },
    ]);
  });
});

describe("DailyCalendarPanel (#399)", () => {
  it("shows monthly heat dots, streak, on-this-day entries and opens notes on click", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12, 0, 0));
    const vault = await makeVault({
      "Daily Notes/2026-12-29.md": "# 29\n",
      "Daily Notes/2026-12-30.md": "# 30\n",
      "Daily Notes/2026-12-31.md": "# 31\n",
      "Daily Notes/2025-12-31.md": "# last year\n",
    });
    const workspace = {
      openFile: vi.fn(),
      setRightPanel: vi.fn(),
    } as unknown as Workspace;
    const app = {
      vault,
      workspace,
      plugins: { revision: new Store(0), isEnabled: () => true },
      commands: { list: () => [], execute: vi.fn(async () => true) },
      obsidianLoadReport: new Store([]),
      obsidianCss: { state: new Store({}) },
    } as never;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(DailyCalendarPanel)));
    });

    expect(host.textContent).toContain("2026 / 12");
    expect(host.textContent).toContain("连续写作 3 天");
    expect(host.textContent).toContain("那年今日");
    for (const day of ["2026-12-29", "2026-12-30", "2026-12-31"]) {
      expect(host.querySelector(`[data-testid="calendar-day-${day}"]`)?.getAttribute("data-written")).toBe("true");
    }
    expect(host.querySelector('[data-testid="calendar-day-2026-12-25"]')?.getAttribute("data-written")).toBe("false");

    await act(async () => {
      (host!.querySelector('[data-testid="calendar-day-2026-12-30"]') as HTMLButtonElement).click();
    });
    expect(workspace.openFile).toHaveBeenLastCalledWith("Daily Notes/2026-12-30.md");

    const onThisDayBtn = host.querySelector('[data-testid="calendar-on-this-day-2025-12-31"]');
    expect(onThisDayBtn?.textContent).toContain("1 年前");
    await act(async () => {
      (onThisDayBtn as HTMLButtonElement).click();
    });
    expect(workspace.openFile).toHaveBeenLastCalledWith("Daily Notes/2025-12-31.md");

    await act(async () => {
      (host!.querySelector('[data-testid="calendar-prev-month"]') as HTMLButtonElement).click();
    });
    expect(host.textContent).toContain("2026 / 11");
  });
});

describe("calendar sidebar registration (#399)", () => {
  it("wires calendar into the daily-note plugin, right-panel registry and i18n", () => {
    expect(KNOWN_BUILTIN_PANELS.has("calendar")).toBe(true);
    expect(RIGHT_PANEL_PLUGIN.calendar).toBe("daily-note");
    expect(resolveRightPanel("calendar", [], () => true)).toBe("calendar");
    expect(isPanelAvailable("calendar", (id) => id !== "daily-note")).toBe(false);
    expect(t("app.tabCalendar")).not.toBe("app.tabCalendar");
    expect(t("settings.dailyNoteExtension")).not.toBe("settings.dailyNoteExtension");
    expect(Icon({ name: "calendar" })).toBeTruthy();

    const commands = new CommandRegistry();
    dailyNotePlugin.onload({
      vault: {} as Vault,
      workspace: { setRightPanel: vi.fn() } as unknown as Workspace,
      commands,
    } as unknown as Parameters<typeof dailyNotePlugin.onload>[0]);
    expect(commands.list().some((c) => c.id === "app:show-daily-calendar")).toBe(true);
  });
});
