/**
 * Scheduled-backup scheduling rules, kept pure so the time math and the
 * missed-run state machine are unit-testable without Tauri or a real clock.
 *
 * The scheduler only runs while the app is open: no system service, no OS plan
 * task, no background daemon. A slot missed while the app was closed is caught
 * up once on the next start: `evaluateSchedule` returns `state: "due"` and the
 * App poll runs one backup. The `missed` flag only marks a gap that catch-up
 * has not yet covered, and drives the "missed" notice when no catch-up run is
 * pending.
 */
/** A persisted backup schedule. `weekday` is 0=Sunday … 6=Saturday, weekly only. */
export interface BackupSchedule {
  enabled: boolean;
  frequency: "daily" | "weekly";
  hour: number;
  minute: number;
  weekday: number;
}

function clampInt(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : NaN;
  if (Number.isNaN(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

/** Validate/clamp a persisted schedule into the canonical shape. */
export function normalizeSchedule(input: Partial<BackupSchedule> | null | undefined): BackupSchedule {
  const frequency = input?.frequency === "weekly" ? "weekly" : "daily";
  return {
    enabled: input?.enabled === true,
    frequency,
    hour: clampInt(input?.hour, 0, 23, 22),
    minute: clampInt(input?.minute, 0, 59, 0),
    weekday: clampInt(input?.weekday, 0, 6, 6),
  };
}

/** Wall-clock slot (local time) for a given date. */
function slotOn(date: Date, s: BackupSchedule): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), s.hour, s.minute, 0, 0);
}

/** Next scheduled slot strictly after `now`, or null when disabled. */
export function nextDueAt(s: BackupSchedule, now: number): number | null {
  if (!s.enabled) return null;
  const nowDate = new Date(now);
  if (s.frequency === "daily") {
    const today = slotOn(nowDate, s);
    if (today.getTime() > now) return today.getTime();
    const tomorrow = new Date(nowDate);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return slotOn(tomorrow, s).getTime();
  }
  for (let i = 0; i < 7; i += 1) {
    const d = new Date(nowDate);
    d.setDate(d.getDate() + i);
    if (d.getDay() !== s.weekday) continue;
    const slot = slotOn(d, s);
    if (slot.getTime() > now) return slot.getTime();
  }
  const d = new Date(nowDate);
  d.setDate(d.getDate() + 7);
  return slotOn(d, s).getTime();
}

/** Most recent scheduled slot at or before `now`, or null when disabled. */
export function lastDueAt(s: BackupSchedule, now: number): number | null {
  if (!s.enabled) return null;
  const nowDate = new Date(now);
  if (s.frequency === "daily") {
    const today = slotOn(nowDate, s);
    if (today.getTime() <= now) return today.getTime();
    const yesterday = new Date(nowDate);
    yesterday.setDate(yesterday.getDate() - 1);
    return slotOn(yesterday, s).getTime();
  }
  for (let i = 0; i < 7; i += 1) {
    const d = new Date(nowDate);
    d.setDate(d.getDate() - i);
    if (d.getDay() !== s.weekday) continue;
    const slot = slotOn(d, s);
    if (slot.getTime() <= now) return slot.getTime();
  }
  const d = new Date(nowDate);
  d.setDate(d.getDate() - 7);
  return slotOn(d, s).getTime();
}

export type ScheduleState = "disabled" | "waiting" | "due";

export interface ScheduleDecision {
  state: ScheduleState;
  nextAt: number | null;
  lastSlot: number | null;
  /** A scheduled slot passed while no successful backup ran since it. */
  missed: boolean;
}

/** A persisted folder grant: session token for later calls, display path for the UI. */
interface ScheduledFolderGrant {
  token: string;
  dir: string;
}

/**
 * Dedupe state for the scheduled poll's "folder must be re-approved" notice.
 * The poll runs every 30s; a dead token stays dead, so the notice fires at
 * most once per token lifetime, and the flag resets once a grant succeeds.
 */
export interface ReapproveNotice {
  reported: boolean;
}

/** Decide the next poll's re-approval notice from the previous state and grant. */
export function decideReapproveNotice(
  prev: ReapproveNotice,
  grant: ScheduledFolderGrant | null,
): { report: boolean; next: ReapproveNotice } {
  if (grant === null) {
    return { report: !prev.reported, next: { reported: true } };
  }
  return { report: false, next: { reported: false } };
}

/**
 * Pure state machine for one poll. `lastRunAt` is the last successful backup
 * (BackupSettings.lastAt). A slot counts as missed when it is newer than the
 * last successful run; a never-run vault reports no miss yet.
 */
export function evaluateSchedule(
  s: BackupSchedule,
  now: number,
  lastRunAt: number | null,
): ScheduleDecision {
  if (!s.enabled) return { state: "disabled", nextAt: null, lastSlot: null, missed: false };
  const nextAt = nextDueAt(s, now);
  const lastSlot = lastDueAt(s, now);
  const missed = lastRunAt !== null && lastSlot !== null && lastSlot > lastRunAt;
  // A slot is due when the latest reached slot post-dates the last successful run.
  // A vault that never ran becomes due once its first slot has passed.
  const due = lastSlot !== null && (lastRunAt === null ? now >= lastSlot : lastSlot > lastRunAt);
  return { state: due ? "due" : "waiting", nextAt, lastSlot, missed };
}
