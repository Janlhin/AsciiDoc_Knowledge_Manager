/**
 * Issue #482 — third-round settings skeleton.
 *
 * Registers the ten standalone settings from the issue's table (review queue,
 * inline snippets, batch confirmation, attachment dedupe, focus mode, workspace
 * startup template, Asciidoctor header attributes, AI diff gate, compat gap
 * log). Feature bodies live in their own issues; this module owns the persisted
 * `adkm.*` keys, defaults and sanitizers so every setting has one observable
 * Store + writer from day one.
 *
 * Every default keeps existing behaviour unchanged. Same localStorage-backed
 * Store + setter pattern as ./appearance.ts: reads are tolerant (corrupt /
 * missing values fall back to the documented default), writes are best-effort
 * (storage unavailable → the change still applies to this session).
 */
import { Store } from "./store";

/* ---------------- tolerant readers / best-effort writers ---------------- */

function readString(key: string, fallback: string): string {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function persistString(key: string, value: string): void {
  try {
    if (value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Snippet folder is stored RAW (trimming happens at consumption, mirroring
 *  `templateFolder`): an explicitly cleared folder stays cleared after reload. */
function persistRawString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable — session-only */
  }
}

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === "true") return true;
    if (v === "false") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function persistBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable — session-only */
  }
}

function readNumber(key: string, fallback: number, sanitize: (raw: unknown) => number): number {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : sanitize(v);
  } catch {
    return fallback;
  }
}

function readSanitizedString(key: string, fallback: string, sanitize: (raw: unknown) => string): string {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : sanitize(v);
  } catch {
    return fallback;
  }
}

function persistNumber(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Finite number from a number or numeric string; anything else → NaN. */
function toFiniteNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim() !== "") return Number(raw);
  return Number.NaN;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = toFiniteNumber(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/* ---------------- review queue (editor) ---------------- */

/** Setting key: document attribute / frontmatter key holding the next due date. */
export const REVIEW_DUE_FIELD_KEY = "adkm.review.dueField";
/** Setting key: maximum number of due notes surfaced per day. */
export const REVIEW_MAX_PER_DAY_KEY = "adkm.review.maxPerDay";
export const REVIEW_DUE_FIELD_DEFAULT = "review_due";
export const REVIEW_MAX_PER_DAY_DEFAULT = 20;
/** Upper bound for maxPerDay — keeps a typo from turning the queue into the vault. */
export const REVIEW_MAX_PER_DAY_MAX = 999;

/** A safe review field name: same charset as an AsciiDoc attribute name and a
 *  leading YAML key, never starting with "-" (which would break YAML blocks). */
const REVIEW_FIELD_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

export function sanitizeReviewDueField(value: unknown): string {
  if (typeof value !== "string") return REVIEW_DUE_FIELD_DEFAULT;
  const trimmed = value.trim();
  return REVIEW_FIELD_RE.test(trimmed) ? trimmed : REVIEW_DUE_FIELD_DEFAULT;
}

export function sanitizeReviewMaxPerDay(value: unknown): number {
  return clampInt(value, REVIEW_MAX_PER_DAY_DEFAULT, 1, REVIEW_MAX_PER_DAY_MAX);
}

/** Due-date field name (default "review_due"; set to "SR-Due" to share dates
 *  with Obsidian Spaced Repetition). */
export const reviewDueField = new Store<string>(
  readSanitizedString(REVIEW_DUE_FIELD_KEY, REVIEW_DUE_FIELD_DEFAULT, sanitizeReviewDueField),
);

export function setReviewDueField(value: string): void {
  const next = sanitizeReviewDueField(value);
  reviewDueField.set(next);
  persistString(REVIEW_DUE_FIELD_KEY, next);
}

/** Daily cap of due notes in the review queue (default 20, clamped 1–999). */
export const reviewMaxPerDay = new Store<number>(
  readNumber(REVIEW_MAX_PER_DAY_KEY, REVIEW_MAX_PER_DAY_DEFAULT, sanitizeReviewMaxPerDay),
);

export function setReviewMaxPerDay(value: number): void {
  const next = sanitizeReviewMaxPerDay(value);
  reviewMaxPerDay.set(next);
  persistNumber(REVIEW_MAX_PER_DAY_KEY, next);
}

/* ---------------- inline snippets (templates) ---------------- */

/** Folder holding inline snippet files; separate from the template folder. */
export const SNIPPET_FOLDER_KEY = "adkm.snippets.folder";
export const SNIPPET_FOLDER_DEFAULT = "snippets";

/** Snippet folder (default "snippets", persisted RAW — trimming and validation
 *  happen at consumption; an empty value disables snippets). */
export const snippetFolder = new Store<string>(readString(SNIPPET_FOLDER_KEY, SNIPPET_FOLDER_DEFAULT));

export function setSnippetFolder(value: string): void {
  snippetFolder.set(value);
  persistRawString(SNIPPET_FOLDER_KEY, value);
}

/* ---------------- batch operations (files & links) ---------------- */

/** Batch actions touching more files than this require a second confirmation. */
export const SEARCH_CONFIRM_BATCH_SIZE_KEY = "adkm.search.confirmBatchSize";
export const SEARCH_CONFIRM_BATCH_SIZE_DEFAULT = 10;
export const SEARCH_CONFIRM_BATCH_SIZE_MIN = 1;
export const SEARCH_CONFIRM_BATCH_SIZE_MAX = 1000;

export function sanitizeSearchConfirmBatchSize(value: unknown): number {
  return clampInt(value, SEARCH_CONFIRM_BATCH_SIZE_DEFAULT, SEARCH_CONFIRM_BATCH_SIZE_MIN, SEARCH_CONFIRM_BATCH_SIZE_MAX);
}

export const searchConfirmBatchSize = new Store<number>(
  readNumber(SEARCH_CONFIRM_BATCH_SIZE_KEY, SEARCH_CONFIRM_BATCH_SIZE_DEFAULT, sanitizeSearchConfirmBatchSize),
);

export function setSearchConfirmBatchSize(value: number): void {
  const next = sanitizeSearchConfirmBatchSize(value);
  searchConfirmBatchSize.set(next);
  persistNumber(SEARCH_CONFIRM_BATCH_SIZE_KEY, next);
}

/* ---------------- attachment dedupe (files & links) ---------------- */

/** Reuse an existing attachment with identical content (SHA-256) instead of
 *  writing a duplicate copy. Default ON. */
export const ATTACHMENT_DEDUPE_BY_HASH_KEY = "adkm.attachments.dedupeByHash";

export const attachmentDedupeByHash = new Store<boolean>(readBool(ATTACHMENT_DEDUPE_BY_HASH_KEY, true));

export function setAttachmentDedupeByHash(on: boolean): void {
  attachmentDedupeByHash.set(on);
  persistBool(ATTACHMENT_DEDUPE_BY_HASH_KEY, on);
}

/* ---------------- focus mode (appearance) ---------------- */

/** Entering focus writing mode also hides sidebars / ribbon / status bar.
 *  Default ON. */
export const FOCUS_AUTO_HIDE_SIDEBARS_KEY = "adkm.focus.autoHideSidebars";

export const focusAutoHideSidebars = new Store<boolean>(readBool(FOCUS_AUTO_HIDE_SIDEBARS_KEY, true));

export function setFocusAutoHideSidebars(on: boolean): void {
  focusAutoHideSidebars.set(on);
  persistBool(FOCUS_AUTO_HIDE_SIDEBARS_KEY, on);
}

/* ---------------- workspace startup template (startup) ---------------- */

/** Workspace template applied automatically at launch. "" = restore the last
 *  session's layout (prior behaviour). Stored RAW, trimmed at consumption. */
export const WORKSPACE_STARTUP_TEMPLATE_KEY = "adkm.workspace.startupTemplate";

export const workspaceStartupTemplate = new Store<string>(readString(WORKSPACE_STARTUP_TEMPLATE_KEY, ""));

export function setWorkspaceStartupTemplate(value: string): void {
  workspaceStartupTemplate.set(value);
  persistString(WORKSPACE_STARTUP_TEMPLATE_KEY, value);
}

/* ---------------- AsciiDoc rendering (page preview) ---------------- */

/** Preview / export honor document header attributes such as `:toc:`,
 *  `:sectnums:` and `:icons:`. Default OFF (prior behaviour). */
export const ASCIIDOCTOR_RESPECT_HEADER_ATTRIBUTES_KEY = "adkm.asciidoctor.respectHeaderAttributes";

export const asciidoctorRespectHeaderAttributes = new Store<boolean>(
  readBool(ASCIIDOCTOR_RESPECT_HEADER_ATTRIBUTES_KEY, false),
);

export function setAsciidoctorRespectHeaderAttributes(on: boolean): void {
  asciidoctorRespectHeaderAttributes.set(on);
  persistBool(ASCIIDOCTOR_RESPECT_HEADER_ATTRIBUTES_KEY, on);
}

/* ---------------- AI review diff gate (ai) ---------------- */

/** Require a line-level diff before AI suggestions are applied. Default ON. */
export const AI_APPLY_REQUIRE_DIFF_KEY = "adkm.ai.applyRequireDiff";

export const aiApplyRequireDiff = new Store<boolean>(readBool(AI_APPLY_REQUIRE_DIFF_KEY, true));

export function setAiApplyRequireDiff(on: boolean): void {
  aiApplyRequireDiff.set(on);
  persistBool(AI_APPLY_REQUIRE_DIFF_KEY, on);
}

/* ---------------- compat diagnostics gap log (plugins) ---------------- */

/** Number of API gap records the compatibility diagnostics panel keeps. */
export const COMPAT_GAP_LOG_LIMIT_KEY = "adkm.compat.gapLogLimit";
export const COMPAT_GAP_LOG_LIMIT_DEFAULT = 200;
export const COMPAT_GAP_LOG_LIMIT_MIN = 1;
export const COMPAT_GAP_LOG_LIMIT_MAX = 10_000;

export function sanitizeCompatGapLogLimit(value: unknown): number {
  return clampInt(value, COMPAT_GAP_LOG_LIMIT_DEFAULT, COMPAT_GAP_LOG_LIMIT_MIN, COMPAT_GAP_LOG_LIMIT_MAX);
}

export const compatGapLogLimit = new Store<number>(
  readNumber(COMPAT_GAP_LOG_LIMIT_KEY, COMPAT_GAP_LOG_LIMIT_DEFAULT, sanitizeCompatGapLogLimit),
);

export function setCompatGapLogLimit(value: number): void {
  const next = sanitizeCompatGapLogLimit(value);
  compatGapLogLimit.set(next);
  persistNumber(COMPAT_GAP_LOG_LIMIT_KEY, next);
}
