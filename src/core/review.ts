/**
 * Issue #470 — spaced-repetition review queue (MVP).
 *
 * A deliberately narrow layer on top of data that ALREADY lives in the note:
 *  - AsciiDoc notes carry `:review_due:` / `:review_interval:` document header
 *    attributes (indexed as `NoteMetadata.adocAttributes`);
 *  - Markdown notes carry the same keys in YAML frontmatter (Obsidian Spaced
 *    Repetition writes `SR-Due:` there; `adkm.review.dueField` maps the due key).
 * No private database is created: every review fact is a document attribute /
 * frontmatter entry, so Obsidian opening the same vault sees and keeps it.
 *
 * Write-back reuses the byte-preserving edit builders (`properties.ts` for
 * YAML, `buildSetAdocAttribute` here for AsciiDoc headers). Open buffers go
 * through the shared `DocumentHandle` (`applyExternalEdits` + `flush`, i.e.
 * the DocumentManager save/flush queue); closed files use `vault.modify`.
 *
 * Scheduling is a hand-rolled SM-2 lite placeholder with three ratings:
 *  - again    → due today,      interval 0 days (stays in today's queue)
 *  - tomorrow → due today + 1,  interval 1 day
 *  - week     → due today + 7,  interval 7 days
 */
import type { DocumentManager } from "./documents";
import { isAsciiDocPath } from "./parsers/asciidoc";
import type { MetadataIndex } from "./metadata";
import { buildSetProperty, type PropertyEdit } from "./properties";
import { Store } from "./store";
import type { NoteMetadata } from "./types";
import type { Vault } from "./vault";

/* ---------------- settings (adkm.review.*) ---------------- */

/** Setting id: document attribute / frontmatter key holding the next due date. */
export const REVIEW_DUE_FIELD_SETTING = "adkm.review.dueField";
/** Setting id: maximum number of due notes surfaced per day. */
export const REVIEW_MAX_PER_DAY_SETTING = "adkm.review.maxPerDay";
export const REVIEW_DUE_FIELD_DEFAULT = "review_due";
export const REVIEW_MAX_PER_DAY_DEFAULT = 20;
/** Field written alongside the due date: the last chosen interval, in days. */
export const REVIEW_INTERVAL_FIELD = "review_interval";

/** Upper bound for maxPerDay — keeps a typo from turning the queue into the whole vault. */
const MAX_PER_DAY_CEILING = 999;

export interface ReviewSettings {
  dueField: string;
  maxPerDay: number;
}

/** A safe review field name: same charset as an AsciiDoc attribute name and a
 *  leading YAML key, never starting with "-" (which would break YAML blocks). */
const FIELD_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

export function sanitizeDueField(value: unknown): string {
  if (typeof value !== "string") return REVIEW_DUE_FIELD_DEFAULT;
  const trimmed = value.trim();
  return FIELD_RE.test(trimmed) ? trimmed : REVIEW_DUE_FIELD_DEFAULT;
}

export function sanitizeMaxPerDay(value: unknown): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(n)) return REVIEW_MAX_PER_DAY_DEFAULT;
  return Math.min(MAX_PER_DAY_CEILING, Math.max(1, Math.floor(n)));
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable — settings stay session-local
  }
}

export function loadReviewSettings(): ReviewSettings {
  return {
    dueField: sanitizeDueField(readStorage(REVIEW_DUE_FIELD_SETTING)),
    maxPerDay: sanitizeMaxPerDay(readStorage(REVIEW_MAX_PER_DAY_SETTING)),
  };
}

export const reviewSettings = new Store<ReviewSettings>(loadReviewSettings());

export function setReviewDueField(value: string): void {
  const dueField = sanitizeDueField(value);
  reviewSettings.update((s) => ({ ...s, dueField }));
  writeStorage(REVIEW_DUE_FIELD_SETTING, dueField);
}

export function setReviewMaxPerDay(value: number): void {
  const maxPerDay = sanitizeMaxPerDay(value);
  reviewSettings.update((s) => ({ ...s, maxPerDay }));
  writeStorage(REVIEW_MAX_PER_DAY_SETTING, String(maxPerDay));
}

/* ---------------- dates (local calendar days, YYYY-MM-DD) ---------------- */

const DUE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local calendar date as YYYY-MM-DD. */
export function todayIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

/** Add whole days to a YYYY-MM-DD date (UTC arithmetic — no DST drift). */
export function addDaysIso(iso: string, days: number): string {
  const m = ISO_DATE_RE.exec(iso);
  if (!m) return iso;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Normalize a raw due value (`YYYY-MM-DD`, optionally with a time suffix) to a
 *  real calendar date, or null when absent / malformed / impossible. */
export function parseDueDate(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const m = DUE_DATE_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/* ---------------- reading notes ---------------- */

/** Case-insensitive lookup of a review field in a note's AsciiDoc header
 *  attributes or YAML frontmatter. Scalar values only (a list never holds a
 *  due date; an empty list reads as absent). */
export function readNoteField(meta: NoteMetadata, field: string): string | null {
  const lower = field.toLowerCase();
  const attrs = meta.adocAttributes;
  if (attrs !== undefined) {
    for (const key of Object.keys(attrs)) {
      if (key.toLowerCase() === lower) return attrs[key] ?? null;
    }
  }
  const fields = meta.frontmatter?.fields;
  if (fields !== undefined) {
    for (const key of Object.keys(fields)) {
      if (key.toLowerCase() !== lower) continue;
      const value = fields[key];
      if (typeof value === "string") return value;
      return value.length > 0 ? value[0] : null;
    }
  }
  return null;
}

function parseInterval(raw: string | null): number | null {
  if (raw === null) return null;
  const m = /^\s*(\d+)(?:\s*d(?:ays?)?)?\s*$/i.exec(raw);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/* ---------------- due queue ---------------- */

export interface ReviewDueItem {
  path: string;
  /** normalized YYYY-MM-DD due date */
  due: string;
  /** last recorded interval in days, when present and valid */
  interval: number | null;
}

export interface DueReviewOptions {
  /** overrides `adkm.review.dueField` */
  dueField?: string;
  /** overrides `adkm.review.maxPerDay` */
  maxPerDay?: number;
  /** overrides "today" (tests / deterministic callers) */
  today?: string;
}

/** Notes whose due date is today or earlier, sorted by due date then path and
 *  capped at `maxPerDay`. Invalid or missing due values are skipped. */
export function listDueReviews(
  metas: readonly NoteMetadata[],
  opts: DueReviewOptions = {},
): ReviewDueItem[] {
  const dueField = sanitizeDueField(opts.dueField ?? REVIEW_DUE_FIELD_DEFAULT);
  const maxPerDay = sanitizeMaxPerDay(opts.maxPerDay ?? REVIEW_MAX_PER_DAY_DEFAULT);
  const today = opts.today ?? todayIso();
  const out: ReviewDueItem[] = [];
  for (const meta of metas) {
    const date = parseDueDate(readNoteField(meta, dueField));
    if (date === null || date > today) continue;
    out.push({
      path: meta.path,
      due: date,
      interval: parseInterval(readNoteField(meta, REVIEW_INTERVAL_FIELD)),
    });
  }
  out.sort((a, b) => a.due.localeCompare(b.due) || a.path.localeCompare(b.path));
  return out.slice(0, maxPerDay);
}

/* ---------------- scheduling ---------------- */

export type ReviewRating = "again" | "tomorrow" | "week";

export interface ReviewSchedule {
  due: string;
  /** days until the next review, written to `:review_interval:` */
  interval: number;
}

const RATING_INTERVAL_DAYS: Readonly<Record<ReviewRating, number>> = {
  again: 0,
  tomorrow: 1,
  week: 7,
};

export function scheduleForRating(rating: ReviewRating, today: string = todayIso()): ReviewSchedule {
  const interval = RATING_INTERVAL_DAYS[rating];
  return { due: addDaysIso(today, interval), interval };
}

/* ---------------- AsciiDoc header attribute edits ---------------- */

const ADOC_HEADING_RE = /^={1,6}\s+/;
const ADOC_ATTR_RE = /^:([A-Za-z0-9_-]+):(.*)$/;
const ADOC_NAME_RE = /^[A-Za-z0-9_-]+$/;
const LINE_BREAK_RE = /[\n\r\u2028\u2029]/;

export function spliceEdit(content: string, edit: PropertyEdit): string {
  return content.slice(0, edit.from) + edit.insert + content.slice(edit.to);
}

/**
 * Byte-preserving write of one AsciiDoc document-header attribute, mirroring
 * the indexer's header scan (`collectAttributes` in parsers/asciidoc.ts):
 * the header is the optional `= Title` line plus the contiguous run of
 * `:name: value` entries (blank lines and `//` comments are transparent)
 * before the first body line.
 *  - an existing header entry with the same name (case-insensitive) is
 *    replaced in place, keeping the authored attribute-name casing;
 *  - otherwise a new line is inserted after the title / last header entry;
 *  - body-level `:name:` lines are never touched.
 * Returns null for unsafe names or values (never guesses).
 */
export function buildSetAdocAttribute(
  content: string,
  name: string,
  value: string,
): PropertyEdit | null {
  if (!ADOC_NAME_RE.test(name)) return null;
  if (LINE_BREAK_RE.test(value)) return null;

  const lower = name.toLowerCase();
  let insertAt = 0;
  let pos = 0;
  while (pos <= content.length) {
    let nl = content.indexOf("\n", pos);
    if (nl === -1) nl = content.length;
    const text = content.slice(pos, nl);
    const lineEnd = nl === content.length ? content.length : nl + 1;

    const attr = ADOC_ATTR_RE.exec(text);
    if (attr) {
      if (attr[1].toLowerCase() === lower) {
        return { from: pos, to: lineEnd, insert: `:${attr[1]}: ${value}\n` };
      }
      insertAt = lineEnd;
      if (nl === content.length) break;
      pos = lineEnd;
      continue;
    }
    if (text.trim() === "" || text.startsWith("//")) {
      if (nl === content.length) break;
      pos = lineEnd;
      continue;
    }
    if (ADOC_HEADING_RE.test(text) && insertAt === 0) {
      insertAt = lineEnd;
      if (nl === content.length) break;
      pos = lineEnd;
      continue;
    }
    break;
  }

  // a header line at EOF may lack its trailing newline — never glue the new
  // attribute onto it
  const lead = insertAt > 0 && content[insertAt - 1] !== "\n" ? "\n" : "";
  return { from: insertAt, to: insertAt, insert: `${lead}:${name}: ${value}\n` };
}

/* ---------------- write-back ---------------- */

type ReviewFieldValue = string | number;

function buildReviewFieldEdit(
  content: string,
  path: string,
  field: string,
  value: ReviewFieldValue,
): PropertyEdit | null {
  // AsciiDoc notes keep review data in document header attributes; every other
  // note format that can carry review data (Markdown) uses YAML frontmatter.
  if (isAsciiDocPath(path)) {
    return buildSetAdocAttribute(content, field, String(value));
  }
  return buildSetProperty(content, field, value);
}

/** The ordered (field, value) pairs a rating writes. When the configured due
 *  field is literally `review_interval`, only the due date is written (the
 *  queue's own interval field would otherwise overwrite it). */
function reviewFieldSteps(
  dueField: string,
  due: string,
  interval: number,
): Array<[string, ReviewFieldValue]> {
  if (dueField.toLowerCase() === REVIEW_INTERVAL_FIELD) return [[dueField, due]];
  return [
    [dueField, due],
    [REVIEW_INTERVAL_FIELD, interval],
  ];
}

export interface ReviewWriteDeps {
  vault: Pick<Vault, "readFresh" | "modify">;
  documents: Pick<DocumentManager, "get">;
  metadata?: Pick<MetadataIndex, "ensureFresh">;
}

export interface ReviewWriteOutcome {
  ok: boolean;
  due: string;
  interval: number;
}

async function refreshReviewMetadata(
  metadata: Pick<MetadataIndex, "ensureFresh"> | undefined,
  documents: Pick<DocumentManager, "get">,
  path: string,
): Promise<void> {
  if (metadata === undefined) return;
  try {
    await metadata.ensureFresh([path], (p) => documents.get(p)?.getText());
  } catch (err) {
    console.warn(`[review] metadata refresh failed for ${path}`, err);
  }
}

/**
 * Apply a rating to `path`: writes the due field + `review_interval` into the
 * document header (`.adoc`) or YAML frontmatter (`.md`).
 *
 * - Open buffer → each field is splices through the shared `DocumentHandle`
 *   (`applyExternalEdits`, one call per step so offsets always match the live
 *   text) which owns the dirty flag, shared undo history and the single
 *   debounced save queue; then `handle.flush()` persists it. Recomputing every
 *   step against the live buffer and applying it in one synchronous block means
 *   a concurrent edit cannot interleave between the two splices.
 * - Closed file → read fresh, build every edit first; a null builder aborts the
 *   WHOLE write (never a partial update), otherwise `vault.modify` writes once.
 */
export async function applyReviewRating(
  deps: ReviewWriteDeps,
  path: string,
  rating: ReviewRating,
  opts: { dueField?: string; today?: string } = {},
): Promise<ReviewWriteOutcome> {
  const dueField = sanitizeDueField(opts.dueField ?? reviewSettings.get().dueField);
  const { due, interval } = scheduleForRating(rating, opts.today ?? todayIso());
  const steps = reviewFieldSteps(dueField, due, interval);

  const handle = deps.documents.get(path);
  if (handle !== null) {
    // synchronous from the first getText() to the last applyExternalEdits()
    let text = handle.getText();
    let changed = false;
    for (const [field, value] of steps) {
      const edit = buildReviewFieldEdit(text, path, field, value);
      if (edit === null) return { ok: false, due, interval };
      handle.applyExternalEdits([edit]);
      text = spliceEdit(text, edit);
      changed = true;
    }
    if (changed) {
      await handle.flush();
      await refreshReviewMetadata(deps.metadata, deps.documents, path);
    }
    return { ok: true, due, interval };
  }

  const content = await deps.vault.readFresh(path);
  let next = content;
  for (const [field, value] of steps) {
    const edit = buildReviewFieldEdit(next, path, field, value);
    if (edit === null) return { ok: false, due, interval };
    next = spliceEdit(next, edit);
  }
  if (next !== content) {
    await deps.vault.modify(path, next);
    await refreshReviewMetadata(deps.metadata, deps.documents, path);
  }
  return { ok: true, due, interval };
}
