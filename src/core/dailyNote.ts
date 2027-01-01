import moment from "moment/min/moment-with-locales";
import { Store } from "./store";
import { expandTemplate } from "./templates";
import type { Vault } from "./vault";
import type { Workspace } from "./workspace";

/* ============================ configurable settings (R48) ============================ */

const FOLDER_KEY = "geode.dailyNote.folder";
const FORMAT_KEY = "geode.dailyNote.format";
const TEMPLATE_KEY = "geode.dailyNote.template";
const EXT_KEY = "geode.dailyNoteExtension";
const DEFAULT_FOLDER = "Daily Notes";
const DEFAULT_FORMAT = "YYYY-MM-DD";
const DEFAULT_EXTENSION = ".md";

/** Back-compat default folder (was the only value pre-R48). */
export const DAILY_FOLDER = DEFAULT_FOLDER;

function readInitial(key: string, fallback: string): string {
  try {
    const stored = localStorage.getItem(key);
    return stored === null ? fallback : stored;
  } catch {
    return fallback;
  }
}

function persist(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — session-only */
  }
}

/** New-note folder (default "Daily Notes", persisted, stored RAW — trim at use). */
export const dailyNoteFolder = new Store<string>(readInitial(FOLDER_KEY, DEFAULT_FOLDER));
export function setDailyNoteFolder(v: string): void {
  dailyNoteFolder.set(v);
  persist(FOLDER_KEY, v);
}

/** moment date format for the filename (default "YYYY-MM-DD", persisted, RAW). */
export const dailyNoteFormat = new Store<string>(readInitial(FORMAT_KEY, DEFAULT_FORMAT));
export function setDailyNoteFormat(v: string): void {
  dailyNoteFormat.set(v);
  persist(FORMAT_KEY, v);
}

/** Optional template note path applied to a freshly-created daily note (default "" = none). */
export const dailyNoteTemplate = new Store<string>(readInitial(TEMPLATE_KEY, ""));
export function setDailyNoteTemplate(v: string): void {
  dailyNoteTemplate.set(v);
  persist(TEMPLATE_KEY, v);
}

/** Daily-note file extension (default ".md", selectable ".adoc" — #399). Stored RAW;
 *  any unknown value falls back to ".md" at consumption (Obsidian compat default). */
export const dailyNoteExtension = new Store<string>(readInitial(EXT_KEY, DEFAULT_EXTENSION));
export function setDailyNoteExtension(v: string): void {
  dailyNoteExtension.set(v);
  persist(EXT_KEY, v);
}

/** Issue #405 (settings batch 2): file extension for daily notes (".md" | ".adoc").
 *  Default ".md" keeps the historical `dailyNotePath` behaviour. Consumers that
 *  create/recognize `.adoc` daily notes are tracked by the AsciiDoc daily-notes
 *  feature issue; this store is the setting skeleton. */
export type DailyNoteExtension = ".adoc" | ".md";
export const DAILY_NOTE_EXTENSION_DEFAULT: DailyNoteExtension = ".md";
const EXTENSION_KEY = "geode.dailyNoteExtension";
/** Whitelist coercion for persisted and UI-supplied extension values. */
export function coerceDailyNoteExtension(value: unknown): DailyNoteExtension {
  return value === ".adoc" ? ".adoc" : ".md";
function readDailyNoteExtension(): DailyNoteExtension {
  try {
    return coerceDailyNoteExtension(localStorage.getItem(EXTENSION_KEY));
  } catch {
    return DAILY_NOTE_EXTENSION_DEFAULT;
export const dailyNoteExtension = new Store<DailyNoteExtension>(readDailyNoteExtension());
  const next = coerceDailyNoteExtension(v);
  dailyNoteExtension.set(next);
  persist(EXTENSION_KEY, next);
/** Effective folder: trimmed + stripped of leading/trailing slashes (a trailing
 *  "/" would otherwise make a "folder//date.md" double-slash path — R17
 *  attachmentFolder precedent), and rejected back to DEFAULT if any segment is
 *  empty / "." / ".." / dot-prefixed (no traversal, no hidden folders — R48 review;
 *  mirrors templates.ts validateDir). A "/" in a configured FORMAT is still NOT
 *  supported (basename parser assumes a flat date filename — known deviation). */
function effFolder(): string {
  const raw = dailyNoteFolder.get().trim().replace(/^\/+|\/+$/g, "");
  if (raw === "") return DEFAULT_FOLDER;
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === "." || seg === ".." || seg.startsWith(".")) return DEFAULT_FOLDER;
  }
  return raw;
}
function effFormat(): string {
  return dailyNoteFormat.get().trim() || DEFAULT_FORMAT;
}

/** Effective extension: only ".adoc" opts in; anything else stays ".md" (#399). */
function effExtension(): ".md" | ".adoc" {
  return dailyNoteExtension.get().trim().toLowerCase() === ".adoc" ? ".adoc" : ".md";
}

/* ============================ pure date helpers ============================ */

/** The configured date stamp for a date (default YYYY-MM-DD, local). */
export function dailyStamp(date: Date): string {
  return moment(date).format(effFormat());
}

export function dailyNotePath(date: Date): string {
  return `${effFolder()}/${dailyStamp(date)}${effExtension()}`;
}

function parseStampWithExt(path: string, ext: ".md" | ".adoc"): Date | null {
  const re = ext === ".adoc" ? /\.adoc$/i : /\.md$/i;
  const base = path.slice(path.lastIndexOf("/") + 1).replace(re, "");
  const m = moment(base, effFormat(), true); // strict
  return m.isValid() ? m.toDate() : null;
}

/** Parse the configured date stamp out of a path's BASENAME → local-midnight Date,
 *  or null. moment STRICT parse against the configured format keeps the R43
 *  over-match guards (embedded digits "12025-06-14.md", date-named PARENT folders
 *  "2020-01-01-backup/2026-06-14.md", impossible dates "2026-13-40") all → null.
 *  Only the configured extension is accepted (gates relative nav). */
export function parseDailyStamp(path: string): Date | null {
  return parseStampWithExt(path, effExtension());
}

/** True iff `path` is a daily note under the configured folder with the configured
 *  extension (gates relative nav so only a REAL daily note seeds the base date —
 *  R43 review fix, #399 extension branch). */
export function isDailyNotePath(path: string): boolean {
  return path.startsWith(effFolder() + "/") && parseDailyStamp(path) !== null;
}

/** Canonical local YYYY-MM-DD key (independent of the configured filename format). */
export function dateKey(date: Date): string {
  return moment(date).format("YYYY-MM-DD");
}

/** Index existing daily notes by canonical local date → vault-relative path.
 *  When configured for ".adoc", legacy ".md" notes under the same folder are
 *  also recognized so the calendar heatmap/streak keeps prior history; the
 *  configured extension wins when both exist for one date. */
export function dailyNotePathByDate(files: readonly { path: string }[]): Map<string, string> {
  const ext = effExtension();
  const exts: ReadonlyArray<".md" | ".adoc"> = ext === ".adoc" ? [".adoc", ".md"] : [".md"];
  const prefix = `${effFolder()}/`;
  const out = new Map<string, string>();
  for (const { path } of files) {
    if (!path.startsWith(prefix)) continue;
    for (const candidate of exts) {
      if (!path.toLowerCase().endsWith(candidate)) continue;
      const date = parseStampWithExt(path, candidate);
      if (date === null) continue;
      const key = dateKey(date);
      if (!out.has(key) || candidate === ext) out.set(key, path);
      break;
    }
  }
  return out;
}

/** Consecutive writing days ending today, or ending yesterday when today is not
 *  written yet (the streak is still alive until the day ends). */
export function dailyWritingStreak(today: Date, written: ReadonlySet<string>): number {
  let cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (!written.has(dateKey(cursor))) {
    cursor = addDays(cursor, -1);
    if (!written.has(dateKey(cursor))) return 0;
  }
  let days = 0;
  while (written.has(dateKey(cursor))) {
    days++;
    cursor = addDays(cursor, -1);
  }
  return days;
}

export interface OnThisDayEntry {
  date: Date;
  path: string;
  yearsAgo: number;
}

/** Previous-year daily notes sharing today's month/day, most recent first. */
export function onThisDay(today: Date, byDate: ReadonlyMap<string, string>): OnThisDayEntry[] {
  const mmdd = `${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const out: OnThisDayEntry[] = [];
  for (const [key, path] of byDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (m === null) continue;
    const year = Number(m[1]);
    if (`${m[2]}-${m[3]}` !== mmdd || year >= today.getFullYear()) continue;
    const date = new Date(year, Number(m[2]) - 1, Number(m[3]));
    if (dateKey(date) !== key) continue;
    out.push({ date, path, yearsAgo: today.getFullYear() - year });
  }
  return out.sort((a, b) => b.date.getTime() - a.date.getTime());
}

export function addDays(date: Date, n: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
}

export function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** 6 weeks x 7 days, Sunday-start, including adjacent-month fill; each cell local midnight. */
export function monthGrid(year: number, month0: number): Date[][] {
  const first = new Date(year, month0, 1);
  const startDay = first.getDate() - first.getDay(); // back to the Sunday on/before the 1st
  const weeks: Date[][] = [];
  for (let w = 0; w < 6; w++) {
    const row: Date[] = [];
    for (let d = 0; d < 7; d++) row.push(new Date(year, month0, startDay + w * 7 + d));
    weeks.push(row);
  }
  return weeks;
}

/* ============================ create/open ============================ */

/** New note body: the configured template (expanded) if set + readable, else a
 *  "# stamp" / "= stamp" heading matching the configured extension (#399). */
async function dailyNoteContent(vault: Vault, date: Date): Promise<string> {
  const ext = effExtension();
  const tpl = dailyNoteTemplate.get().trim();
  if (tpl) {
    const explicitExt = /\.(?:md|adoc)$/i.exec(tpl)?.[0].toLowerCase();
    const tplPath = explicitExt ? tpl : `${tpl}${ext}`;
    if (vault.fileExists(tplPath)) {
      try {
        const raw = await vault.read(tplPath);
        return expandTemplate(raw, { title: dailyStamp(date), now: date });
      } catch (err) {
        console.error("[daily-note] template read failed — falling back to heading", err);
      }
    }
  }
  return `${ext === ".adoc" ? "=" : "#"} ${dailyStamp(date)}\n\n`;
}

/** Open (creating if needed) the daily note for `date`, honoring the configured
 *  folder/format/extension/template. When configured for ".adoc", an existing
 *  legacy ".md" note for that date is opened instead of creating a duplicate.
 *  Decoupled (explicit vault+workspace) so any caller with a vault and workspace
 *  can reuse it. */
export async function openOrCreateDailyNote(vault: Vault, workspace: Workspace, date: Date): Promise<void> {
  const configured = dailyNotePath(date);
  const path = effExtension() === ".adoc" && !vault.fileExists(configured)
    ? dailyNotePathByDate(vault.getFiles()).get(dateKey(date)) ?? configured
    : configured;
  if (!vault.fileExists(path)) {
    try { await vault.createFolder(effFolder()); } catch { /* folder exists */ }
    try {
      await vault.create(path, await dailyNoteContent(vault, date));
    } catch (err) {
      // create can reject because the note appeared meanwhile (race / the file
      // already existed on disk): still open it. Only bail if it truly isn't there.
      if (!vault.fileExists(path)) { console.error("[daily-note] create failed", err); return; }
    }
  }
  workspace.openFile(path);
}
