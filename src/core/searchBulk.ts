/**
 * Issue #472 — batch operations for the search-result selection:
 * add tag, set property, move to folder, export. NO batch delete (deliberate:
 * smaller accidental-damage surface — see the issue).
 *
 * Data-safety contract (mirrors tagRewrite / propertyRewrite / linkRewrite):
 *  - runs are serialized on one module-level queue, so two concurrent batch
 *    actions can never interleave read→write on the same file;
 *  - each run captures ONCE: `documents.flushAll()` then
 *    `metadata.ensureFresh(getOpenPaths(), bufferText)` (autosave converges);
 *  - every file is read from its source of truth — the open DocumentHandle's
 *    buffer when open, else `vault.readFresh` (never a cached snapshot) — and
 *    rewritten one file at a time;
 *  - open files are edited through `DocumentHandle.applyExternalEdits` (one CM
 *    transaction, undoable, schedules autosave); closed files via
 *    `vault.modify`;
 *  - frontmatter goes through `properties.buildSetProperty` (never hand-written
 *    YAML) and each rewrite is re-parsed before it is written; a failed
 *    verification skips that file and reports it — never a blind write;
 *  - moves reuse the vetted `renameWithLinkUpdate` throat + `explorerMove`
 *    no-op/collision guards;
 *  - per-file try/catch: one failure never aborts the rest of the batch, and
 *    every file yields a success/failure row for the UI summary.
 */
import type { DocumentHandle, DocumentManager } from "./documents";
import { saveTextFile, type SaveTextFileOptions } from "./export";
import { findFolder, resolveDropTarget, wouldCollide } from "./explorerMove";
import { renameWithLinkUpdate } from "./linkRewrite";
import { asList, parseDocument, parseFrontmatter } from "./metadata";
import type { MetadataIndex } from "./metadata";
import { isAsciiDocPath } from "./parsers/asciidoc";
import { buildSetProperty, isInsertableKey, parseProperties, type PropertyEdit } from "./properties";
import { isValidTagName } from "./tagRewrite";
import { basename, parentPath, type Vault } from "./vault";

export interface BulkDeps {
  vault: Vault;
  metadata: MetadataIndex;
  documents: DocumentManager;
}

/** Operation-level rejection (nothing was written). */
export type BulkErrorCode = "invalid-tag" | "invalid-key" | "invalid-target";

/** Stable per-file outcome codes (the UI localizes them). */
export type BulkReason =
  | "unchanged"
  | "missing"
  | "read-failed"
  | "collision"
  | "target-missing"
  | "unwritable"
  | "verify-failed"
  | "write-failed";

export interface BulkFileResult {
  path: string;
  /** true = applied, or already satisfied (`changed: false, reason: "unchanged"`) */
  ok: boolean;
  /** true when the file was actually rewritten or moved */
  changed: boolean;
  reason?: BulkReason;
  /** raw error text (for logs / tooltips; never shown as the primary label) */
  detail?: string;
}

export interface BulkResult {
  /** set when the operation was rejected before touching any file */
  error?: BulkErrorCode;
  results: BulkFileResult[];
}

export type BulkExportState = "saved" | "cancelled" | "failed";

export interface BulkExportResult extends BulkResult {
  saved: BulkExportState;
  fileName: string;
}

export type BulkSaveFn = (
  content: string,
  opts: SaveTextFileOptions,
) => Promise<"saved" | "cancelled">;

/** Serializes batch runs (tagRewrite precedent): a failed predecessor never
 *  poisons the queue. Each run re-captures from the post-predecessor state. */
let runTail: Promise<unknown> = Promise.resolve();

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = runTail.then(task, task);
  runTail = run.catch(() => {});
  return run;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Converge autosave buffers + metadata index before discovery/rewrite. */
async function capture(deps: BulkDeps): Promise<void> {
  await deps.documents.flushAll();
  await deps.metadata.ensureFresh(deps.documents.getOpenPaths(), (p) => deps.documents.get(p)?.getText());
}

type SourceRead =
  | { ok: true; content: string; handle: DocumentHandle | null }
  | { ok: false; reason: BulkReason; detail?: string };

/** Source of truth: open buffer when the file is open, else a fresh disk read. */
async function readSource(deps: BulkDeps, path: string): Promise<SourceRead> {
  const handle = deps.documents.get(path);
  if (handle !== null) return { ok: true, content: handle.getText(), handle };
  if (!deps.vault.fileExists(path)) return { ok: false, reason: "missing" };
  try {
    return { ok: true, content: await deps.vault.readFresh(path), handle: null };
  } catch (err) {
    return { ok: false, reason: "read-failed", detail: errMessage(err) };
  }
}

function spliceEdit(content: string, edit: PropertyEdit): string {
  return content.slice(0, edit.from) + edit.insert + content.slice(edit.to);
}

type FilePlan =
  | { kind: "unchanged" }
  | { kind: "edit"; edit: PropertyEdit; rewritten: string }
  | { kind: "fail"; reason: BulkReason; detail?: string };

/** Shared serial rewrite loop: capture once, then one file at a time. */
async function runRewrites(
  deps: BulkDeps,
  paths: readonly string[],
  plan: (path: string, content: string) => FilePlan,
): Promise<BulkResult> {
  return serialize(async () => {
    await capture(deps);
    const results: BulkFileResult[] = [];
    for (const path of paths) {
      const src = await readSource(deps, path);
      if (!src.ok) {
        results.push({ path, ok: false, changed: false, reason: src.reason, detail: src.detail });
        continue;
      }
      let next: FilePlan;
      try {
        next = plan(path, src.content);
      } catch (err) {
        const detail = errMessage(err);
        console.warn(`[searchBulk] plan failed for ${path}: ${detail}`);
        results.push({ path, ok: false, changed: false, reason: "unwritable", detail });
        continue;
      }
      if (next.kind === "unchanged") {
        results.push({ path, ok: true, changed: false, reason: "unchanged" });
        continue;
      }
      if (next.kind === "fail") {
        results.push({ path, ok: false, changed: false, reason: next.reason, detail: next.detail });
        continue;
      }
      try {
        if (src.handle !== null) {
          // open file → single CM transaction (undoable, schedules autosave)
          src.handle.applyExternalEdits([next.edit]);
        } else {
          await deps.vault.modify(path, next.rewritten);
        }
        results.push({ path, ok: true, changed: true });
      } catch (err) {
        const detail = errMessage(err);
        console.warn(`[searchBulk] write failed for ${path}: ${detail}`);
        results.push({ path, ok: false, changed: false, reason: "write-failed", detail });
      }
    }
    return { results };
  });
}

/* ---------------- AsciiDoc header helpers ---------------- */

const ADOC_ATTR_KEY_RE = /^[A-Za-z0-9_-]+$/;
const ADOC_ATTR_LINE_RE = /^:([A-Za-z0-9_-]+):[ \t]*([^\n]*)$/gm;

/** Insert a new document-header attribute line: after the leading `= Title`
 *  line when present, otherwise at the top of the document. */
function insertAdocHeaderLine(content: string, line: string): PropertyEdit {
  const nl = content.indexOf("\n");
  const firstLine = nl === -1 ? content : content.slice(0, nl);
  if (/^=\s+\S/.test(firstLine)) {
    if (nl === -1) return { from: content.length, to: content.length, insert: `\n${line}` };
    return { from: nl + 1, to: nl + 1, insert: `${line}\n` };
  }
  return { from: 0, to: 0, insert: `${line}\n` };
}

/** Append `tag` to the `:tags:` header line, or insert one if the note has none. */
function buildAddAdocTag(content: string, tag: string): PropertyEdit | null {
  const re = /^:tags:[ \t]*([^\n]*)$/gim;
  const m = re.exec(content);
  if (!m) return insertAdocHeaderLine(content, `:tags: ${tag}`);
  let lineEnd = content.indexOf("\n", m.index);
  if (lineEnd === -1) lineEnd = content.length;
  const trimmed = content.slice(m.index, lineEnd).replace(/[ \t]+$/, "");
  const insert = m[1].trim() !== "" ? `${trimmed}, ${tag}` : `${trimmed} ${tag}`;
  return { from: m.index, to: lineEnd, insert };
}

function adocAttrLine(key: string, value: string): string {
  return value === "" ? `:${key}:` : `:${key}: ${value}`;
}

/** Set an AsciiDoc document-header attribute (existing line updated in place,
 *  otherwise inserted after the title). Returns null if `key` is not a valid
 *  attribute name. */
function buildSetAdocAttribute(content: string, key: string, value: string): PropertyEdit | null {
  if (!ADOC_ATTR_KEY_RE.test(key)) return null;
  const lower = key.toLowerCase();
  const re = new RegExp(ADOC_ATTR_LINE_RE.source, "gm");
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m[1].toLowerCase() !== lower) continue;
    let lineEnd = content.indexOf("\n", m.index);
    if (lineEnd === -1) lineEnd = content.length;
    return { from: m.index, to: lineEnd, insert: adocAttrLine(m[1], value) };
  }
  return insertAdocHeaderLine(content, adocAttrLine(key, value));
}

/* ---------------- batch: add tag ---------------- */

/** Authored frontmatter key for tags (`tags` preferred, else `tag`), mirroring
 *  tagRewrite's case-insensitive lookup so we never create a duplicate key. */
function tagKeyOf(fields: Record<string, string | string[]>): string {
  for (const cand of ["tags", "tag"]) {
    const k = Object.keys(fields).find((kk) => kk.toLowerCase() === cand);
    if (k !== undefined) return k;
  }
  return "tags";
}

function planAddTag(path: string, content: string, tag: string): FilePlan {
  const lower = tag.toLowerCase();
  if (parseDocument(path, content).tags.some((t) => t.tag.toLowerCase() === lower)) {
    return { kind: "unchanged" };
  }
  if (isAsciiDocPath(path)) {
    const edit = buildAddAdocTag(content, tag);
    if (edit === null) return { kind: "fail", reason: "unwritable" };
    const rewritten = spliceEdit(content, edit);
    if (!parseDocument(path, rewritten).tags.some((t) => t.tag.toLowerCase() === lower)) {
      return { kind: "fail", reason: "verify-failed", detail: "tag not indexed after rewrite" };
    }
    return { kind: "edit", edit, rewritten };
  }
  const fm = parseFrontmatter(content);
  const key = tagKeyOf(fm?.fields ?? {});
  const existing = asList(fm?.fields[key])
    .map((t) => t.replace(/^#/, "").trim())
    .filter((t) => t !== "");
  const edit = buildSetProperty(content, key, [...existing, tag]);
  if (edit === null) return { kind: "fail", reason: "unwritable", detail: "tags property cannot be serialized" };
  const rewritten = spliceEdit(content, edit);
  if (!parseDocument(path, rewritten).tags.some((t) => t.tag.toLowerCase() === lower)) {
    return { kind: "fail", reason: "verify-failed", detail: "tag not indexed after rewrite" };
  }
  return { kind: "edit", edit, rewritten };
}

/** Add `tag` to each selected file (markdown frontmatter / AsciiDoc `:tags:`). */
export async function bulkAddTags(
  deps: BulkDeps,
  paths: readonly string[],
  rawTag: string,
): Promise<BulkResult> {
  const tag = rawTag.trim().replace(/^#+/, "").trim();
  if (!isValidTagName(tag)) return { error: "invalid-tag", results: [] };
  return runRewrites(deps, paths, (path, content) => planAddTag(path, content, tag));
}

/* ---------------- batch: set property ---------------- */

function planSetProperty(path: string, content: string, key: string, value: string): FilePlan {
  if (isAsciiDocPath(path)) {
    if (!ADOC_ATTR_KEY_RE.test(key) || /[\n\r\u2028\u2029]/.test(value)) {
      return { kind: "fail", reason: "unwritable", detail: "invalid AsciiDoc attribute key/value" };
    }
    const v = value.trim();
    const edit = buildSetAdocAttribute(content, key, v);
    if (edit === null) return { kind: "fail", reason: "unwritable" };
    const rewritten = spliceEdit(content, edit);
    const after = parseDocument(path, rewritten);
    // parseAsciiDoc records every attribute EXCEPT `tags` in adocAttributes
    const actual =
      key.toLowerCase() === "tags" ? readAdocAttr(rewritten, key) : after.adocAttributes?.[key.toLowerCase()];
    if (actual !== v) {
      return { kind: "fail", reason: "verify-failed", detail: "attribute not set after rewrite" };
    }
    return { kind: "edit", edit, rewritten };
  }
  if (!isInsertableKey(key)) return { kind: "fail", reason: "unwritable", detail: "invalid property key" };
  const edit = buildSetProperty(content, key, value);
  if (edit === null) return { kind: "fail", reason: "unwritable", detail: "property cannot be serialized" };
  const rewritten = spliceEdit(content, edit);
  const parsed = parseProperties(rewritten);
  const entry = parsed?.entries.find((e) => !e.opaque && e.key.toLowerCase() === key.toLowerCase());
  if (!entry || entry.value !== value) {
    return { kind: "fail", reason: "verify-failed", detail: "property not set after rewrite" };
  }
  return { kind: "edit", edit, rewritten };
}

/** Raw value of an AsciiDoc `:key:` line (trimmed), or null when absent. */
function readAdocAttr(content: string, key: string): string | null {
  const lower = key.toLowerCase();
  const re = new RegExp(ADOC_ATTR_LINE_RE.source, "gm");
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    if (m[1].toLowerCase() === lower) return m[2].trim();
  }
  return null;
}

/** Set `key: value` on each selected file (markdown frontmatter / AsciiDoc header). */
export async function bulkSetProperty(
  deps: BulkDeps,
  paths: readonly string[],
  rawKey: string,
  value: string,
): Promise<BulkResult> {
  const key = rawKey.trim();
  if (key === "") return { error: "invalid-key", results: [] };
  return runRewrites(deps, paths, (path, content) => planSetProperty(path, content, key, value));
}

/* ---------------- batch: move to folder ---------------- */

/**
 * Move each selected file into `targetFolder` ("" / null = vault root). Uses
 * the same guards as the Explorer drop (`resolveDropTarget` no-op +
 * `wouldCollide`) and the vetted `renameWithLinkUpdate` write throat, so
 * incoming links are rewritten and a same-name collision never overwrites.
 */
export async function bulkMoveFiles(
  deps: BulkDeps,
  paths: readonly string[],
  targetFolder: string | null,
): Promise<BulkResult> {
  const target = (targetFolder ?? "").replace(/^\/+|\/+$/g, "");
  if (target !== "" && !deps.vault.folderExists(target)) {
    return { error: "invalid-target", results: [] };
  }
  return serialize(async () => {
    await capture(deps);
    const results: BulkFileResult[] = [];
    for (const path of paths) {
      if (!deps.vault.fileExists(path)) {
        results.push({ path, ok: false, changed: false, reason: "missing" });
        continue;
      }
      const tree = deps.vault.tree.get();
      if (tree === null || (target !== "" && findFolder(tree, target) === null)) {
        results.push({ path, ok: false, changed: false, reason: "target-missing" });
        continue;
      }
      if (parentPath(path) === target) {
        results.push({ path, ok: true, changed: false, reason: "unchanged" });
        continue;
      }
      const dest = resolveDropTarget(tree, path, target === "" ? null : target);
      if (dest === null) {
        results.push({ path, ok: false, changed: false, reason: "target-missing" });
        continue;
      }
      if (wouldCollide(tree, path, dest)) {
        results.push({ path, ok: false, changed: false, reason: "collision" });
        continue;
      }
      const newPath = dest === "" ? basename(path) : `${dest}/${basename(path)}`;
      try {
        await renameWithLinkUpdate(deps, path, newPath);
        results.push({ path, ok: true, changed: true });
      } catch (err) {
        const detail = errMessage(err);
        console.warn(`[searchBulk] move failed for ${path}: ${detail}`);
        results.push({ path, ok: false, changed: false, reason: "write-failed", detail });
      }
    }
    return { results };
  });
}

/* ---------------- batch: export ---------------- */

/** Concatenate the selected notes into one portable Markdown bundle. Pure —
 *  exported for the unit test. */
export function buildBulkExportText(entries: ReadonlyArray<{ path: string; content: string }>): string {
  return entries.map((e) => `# ${e.path}\n\n${e.content.replace(/\s+$/, "")}\n`).join("\n");
}

/** Bundle the selected notes and save them as one `.md` file. Read-only on
 *  the vault: open files export their current buffer, closed files a fresh
 *  disk read. The saver is injectable (UI passes `saveTextFile`). */
export async function bulkExportNotes(
  deps: BulkDeps,
  paths: readonly string[],
  save: BulkSaveFn = saveTextFile,
  fileName?: string,
): Promise<BulkExportResult> {
  const results: BulkFileResult[] = [];
  const entries: Array<{ path: string; content: string }> = [];
  for (const path of paths) {
    const src = await readSource(deps, path);
    if (!src.ok) {
      results.push({ path, ok: false, changed: false, reason: src.reason, detail: src.detail });
      continue;
    }
    entries.push({ path, content: src.content });
    results.push({ path, ok: true, changed: false });
  }
  const name = fileName ?? `adkm-export-${entries.length}-notes.md`;
  if (entries.length === 0) return { saved: "failed", fileName: name, results };
  try {
    const outcome = await save(buildBulkExportText(entries), {
      suggestedName: name,
      filterName: "Markdown",
      extensions: ["md"],
    });
    return { saved: outcome, fileName: name, results };
  } catch (err) {
    console.warn(`[searchBulk] export failed: ${errMessage(err)}`);
    return { saved: "failed", fileName: name, results };
  }
}
