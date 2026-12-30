// @vitest-environment jsdom
/**
 * Scheduled-backup scheduling: pure time math and the missed-run state machine.
 *
 * These tests pin the daily/weekly slot calculation, the "slot passed while the
 * app was closed" detection, and the due/waiting/disabled states. No Tauri,
 * no real clock — every timestamp is injected.
 */
import { describe, expect, it } from "vitest";
import {
  decideReapproveNotice,
  evaluateSchedule,
  lastDueAt,
  nextDueAt,
  normalizeSchedule,
  type BackupSchedule,
} from "@core/backup/backupSchedule";

const at = (y: number, m: number, d: number, h: number, min: number) =>
  new Date(y, m - 1, d, h, min, 0, 0).getTime();

const daily = (hour: number, minute: number): BackupSchedule => ({
  enabled: true,
  frequency: "daily",
  hour,
  minute,
  weekday: 6,
});

describe("normalizeSchedule", () => {
  it("fills defaults for a missing or garbage input", () => {
    expect(normalizeSchedule(null)).toEqual({ enabled: false, frequency: "daily", hour: 22, minute: 0, weekday: 6 });
    expect(normalizeSchedule({})).toMatchObject({ frequency: "daily", hour: 22, minute: 0, weekday: 6 });
  });

  it("clamps hour, minute and weekday into range", () => {
    expect(normalizeSchedule({ enabled: true, hour: 99, minute: 70, weekday: -3 })).toEqual({
      enabled: true,
      frequency: "daily",
      hour: 23,
      minute: 59,
      weekday: 0,
    });
  });

  it("keeps weekly frequency and an explicit enabled flag", () => {
    expect(normalizeSchedule({ enabled: true, frequency: "weekly", weekday: 3 })).toMatchObject({
      enabled: true,
      frequency: "weekly",
      weekday: 3,
    });
  });
});

describe("nextDueAt — daily", () => {
  it("returns today's slot when it is still in the future", () => {
    const now = at(2026, 11, 16, 10, 0);
    expect(nextDueAt(daily(22, 0), now)).toBe(at(2026, 11, 16, 22, 0));
  });

  it("rolls to tomorrow when today's slot has passed", () => {
    const now = at(2026, 11, 16, 23, 0);
    expect(nextDueAt(daily(22, 0), now)).toBe(at(2026, 11, 17, 22, 0));
  });

  it("is null when the schedule is disabled", () => {
    expect(nextDueAt({ ...daily(22, 0), enabled: false }, at(2026, 11, 16, 10, 0))).toBeNull();
  });
});

describe("nextDueAt — weekly", () => {
  const weekly = (weekday: number, hour: number): BackupSchedule => ({
    enabled: true,
    frequency: "weekly",
    hour,
    minute: 0,
    weekday,
  });

  it("advances to the next matching weekday", () => {
    // Sunday 2026-11-15 10:00 → next Monday 2026-11-16 22:00
    const now = at(2026, 11, 15, 10, 0);
    expect(nextDueAt(weekly(1, 22), now)).toBe(at(2026, 11, 16, 22, 0));
  });

  it("keeps today when today matches and the slot is future", () => {
    // Saturday 2026-11-21 10:00, weekday 6 → today 22:00
    const now = at(2026, 11, 21, 10, 0);
    expect(nextDueAt(weekly(6, 22), now)).toBe(at(2026, 11, 21, 22, 0));
  });

  it("steps back a week when this week's slot already passed", () => {
    // Saturday 2026-11-21 23:00, slot 22:00 → next Saturday 2026-11-28 22:00
    const now = at(2026, 11, 21, 23, 0);
    expect(nextDueAt(weekly(6, 22), now)).toBe(at(2026, 11, 28, 22, 0));
  });
});

describe("lastDueAt", () => {
  it("returns today's slot when it has already passed", () => {
    const now = at(2026, 11, 16, 23, 0);
    expect(lastDueAt(daily(22, 0), now)).toBe(at(2026, 11, 16, 22, 0));
  });

  it("returns yesterday's slot when today's slot is still future", () => {
    const now = at(2026, 11, 16, 10, 0);
    expect(lastDueAt(daily(22, 0), now)).toBe(at(2026, 11, 15, 22, 0));
  });
});

describe("evaluateSchedule state machine", () => {
  it("reports disabled when turned off", () => {
    const d = evaluateSchedule({ ...daily(22, 0), enabled: false }, at(2026, 11, 16, 23, 0), at(2026, 11, 16, 21, 0));
    expect(d).toEqual({ state: "disabled", nextAt: null, lastSlot: null, missed: false });
  });

  it("is waiting before the next slot, with no miss", () => {
    const now = at(2026, 11, 16, 10, 0);
    const d = evaluateSchedule(daily(22, 0), now, at(2026, 11, 15, 22, 0));
    expect(d.state).toBe("waiting");
    expect(d.missed).toBe(false);
    expect(d.nextAt).toBe(at(2026, 11, 16, 22, 0));
  });

  it("is due once now reaches the next slot", () => {
    const now = at(2026, 11, 16, 22, 30);
    const d = evaluateSchedule(daily(22, 0), now, at(2026, 11, 15, 22, 0));
    expect(d.state).toBe("due");
  });

  it("flags a missed slot when the last run predates it", () => {
    const now = at(2026, 11, 16, 23, 0);
    const d = evaluateSchedule(daily(22, 0), now, at(2026, 11, 16, 21, 0));
    expect(d.missed).toBe(true);
    expect(d.lastSlot).toBe(at(2026, 11, 16, 22, 0));
  });

  it("does not miss when the last run was after the latest slot", () => {
    const now = at(2026, 11, 16, 23, 0);
    const d = evaluateSchedule(daily(22, 0), now, at(2026, 11, 16, 22, 30));
    expect(d.missed).toBe(false);
  });

  it("reports no miss for a vault that never ran a backup", () => {
    const now = at(2026, 11, 16, 23, 0);
    expect(evaluateSchedule(daily(22, 0), now, null).missed).toBe(false);
  });
});

describe("decideReapproveNotice — re-approval notice dedupe", () => {
  const grant = { token: "session-token", dir: "C:/Vaults/Backups" };

  it("fires the notice once when the first poll comes back null", () => {
    const next = decideReapproveNotice({ reported: false }, null);
    expect(next).toEqual({ report: true, next: { reported: true } });
  });

  it("stays silent on repeated null grants so the 30s poll does not spam toasts", () => {
    const first = decideReapproveNotice({ reported: false }, null);
    const second = decideReapproveNotice(first.next, null);
    expect(second).toEqual({ report: false, next: { reported: true } });
  });

  it("resets the flag once a grant succeeds again", () => {
    const afterNull = decideReapproveNotice({ reported: true }, null);
    const afterGrant = decideReapproveNotice(afterNull.next, grant);
    expect(afterGrant).toEqual({ report: false, next: { reported: false } });
  });

  it("does not notify on a fresh successful grant", () => {
    expect(decideReapproveNotice({ reported: false }, grant)).toEqual({
      report: false,
      next: { reported: false },
    });
  });
});
