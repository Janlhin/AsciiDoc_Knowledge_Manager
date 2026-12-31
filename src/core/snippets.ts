/**
 * Inline snippets (issue #471) — a lightweight abbreviation library that sits
 * next to whole-note templates (`core/templates.ts`) instead of replacing them.
 *
 * Snippet files live under the configured folder (`adkm.snippets.folder`,
 * default `"snippets"`, recursive) and must be `.txt` or `.adoc`. Format:
 *
 *   ;trigger optional description
 *   body line 1
 *   body line 2 with $0 and $SELECTION
 *
 * The first-line header is optional — without it the trigger is the filename
 * stem. `$0` marks the final cursor position (default: end of the expansion);
 * `$SELECTION` is replaced by the text selected when the snippet is expanded
 * (empty when nothing is selected). Expansion is single-pass, so markers
 * inside the selection are never re-scanned.
 *
 * The snippet folder is excluded from the note index (`Vault.getIndexableFiles`)
 * so snippets never show up as notes, search hits or templates.
 */
import { extensionOf } from "./parsers/indexable";
import { fuzzyMatch } from "./search/fuzzy";
import { Store } from "./store";
import type { FileNode } from "./types";
import type { Vault } from "./vault";

const FOLDER_KEY = "adkm.snippets.folder";

/** Default snippet folder — relative to the vault root. */
const DEFAULT_FOLDER = "snippets";

function readInitial(): string {
  try {
    const stored = localStorage.getItem(FOLDER_KEY);
    return stored === null ? DEFAULT_FOLDER : stored;
  } catch {
    return DEFAULT_FOLDER;
  }
}

/** Snippet folder setting (default "snippets", persisted RAW — trimming and
 *  validation happen at consumption, mirroring `templateFolder`). */
export const snippetFolder = new Store<string>(readInitial());

export function setSnippetFolder(v: string): void {
  snippetFolder.set(v);
  try {
    localStorage.setItem(FOLDER_KEY, v);
  } catch {
    /* storage unavailable — session-only */
  }
}

/** Trigger characters: ASCII word chars / hyphen plus CJK (ADKM is CJK-first).
 *  Shared by the header parser, filename fallback and the `;` trigger gate. */
const TRIGGER_CHARS = "A-Za-z0-9_\\u4e00-\\u9fff-";
const TRIGGER_RE = new RegExp(`^[${TRIGGER_CHARS}]+$`);
const HEADER_RE = new RegExp(`^;([${TRIGGER_CHARS}]+)(?:[ \\t]+(.*))?$`);
const TRIGGER_AT = new RegExp(`(^|\\s)(;[${TRIGGER_CHARS}]*)$`);

/** Folder consumption form: trim + strip surrounding slashes; "" or any
 *  empty / "." / ".." / dot-prefixed segment → null (unconfigured/invalid).
 *  Same validation spirit as `listTemplates`; a null folder disables snippets
 *  and excludes nothing. */
export function normalizeSnippetFolder(raw: string): string | null {
  const folder = raw.trim().replace(/^\/+|\/+$/g, "");
  if (folder === "") return null;
  for (const seg of folder.split("/")) {
    if (seg === "" || seg === "." || seg === ".." || seg.startsWith(".")) return null;
  }
  return folder;
}

/** True when `path` lives inside the configured snippet folder (the folder is
 *  excluded from `Vault.getIndexableFiles()`). */
export function isSnippetPath(path: string): boolean {
  const folder = normalizeSnippetFolder(snippetFolder.get());
  return folder !== null && path.startsWith(`${folder}/`);
}

/** Snippet files are plain text or AsciiDoc; everything else is ignored. */
export function isSnippetFile(path: string): boolean {
  const ext = extensionOf(path);
  return ext === "txt" || ext === "adoc";
}

function stemOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

export interface Snippet {
  /** vault-relative path of the snippet file */
  path: string;
  /** abbreviation typed after `;` */
  trigger: string;
  /** optional description from the first-line header ("" when absent) */
  description: string;
  /** body template (header stripped) with `$0` / `$SELECTION` placeholders */
  body: string;
}

/**
 * Parse one snippet file. Returns null for non-`.txt`/`.adoc` files and for
 * files whose filename cannot form a trigger (when no header is present).
 * A first line that is not a valid `;trigger[ description]` header is kept as
 * body text. CRLF headers and a leading UTF-8 BOM are tolerated.
 */
export function parseSnippetFile(path: string, content: string): Snippet | null {
  if (!isSnippetFile(path)) return null;
  const raw = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const nl = raw.indexOf("\n");
  const firstLine = (nl === -1 ? raw : raw.slice(0, nl)).replace(/\r$/, "");
  const rest = nl === -1 ? "" : raw.slice(nl + 1);
  const header = HEADER_RE.exec(firstLine);
  if (header !== null) {
    return { path, trigger: header[1], description: (header[2] ?? "").trim(), body: rest };
  }
  const stem = stemOf(path);
  if (!TRIGGER_RE.test(stem)) return null;
  return { path, trigger: stem, description: "", body: raw };
}

/** Files under the snippet folder that are candidates for parsing. */
function snippetFiles(vault: Pick<Vault, "getFiles">): FileNode[] {
  const folder = normalizeSnippetFolder(snippetFolder.get());
  if (folder === null) return [];
  const prefix = `${folder}/`;
  return vault
    .getFiles()
    .filter((f) => f.path.startsWith(prefix) && isSnippetFile(f.path))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Per-vault snippet cache (review of #471): the completion source runs on
 *  every keystroke, so unchanged files must not be re-read. Two layers:
 *  - per-file mtime + size validation — files that report no metadata (some
 *    test doubles) are simply re-read every time;
 *  - any vault change event drops that vault's whole cache, so in-session
 *    edits invalidate even when the tree's metadata snapshot is stale. */
interface CachedSnippet {
  mtime: number;
  size: number;
  /** parsed snippet, or null for a file that read/parse-filtered out */
  snippet: Snippet | null;
}
const snippetCache = new WeakMap<object, Map<string, CachedSnippet>>();

/** Vault change events that make cached snippet entries suspect. */
const SNIPPET_CACHE_RESETS = [
  "vault:changed",
  "vault:external-changed",
  "file:modified",
  "file:created",
  "file:deleted",
  "file:renamed",
] as const;

function snippetCacheFor(vault: Pick<Vault, "getFiles" | "read">): Map<string, CachedSnippet> {
  let cache = snippetCache.get(vault);
  if (cache === undefined) {
    cache = new Map();
    snippetCache.set(vault, cache);
    const events = (vault as Partial<Vault>).events;
    if (events !== undefined && typeof events.on === "function") {
      for (const event of SNIPPET_CACHE_RESETS) {
        events.on(event, () => cache!.clear());
      }
    }
  }
  return cache;
}

/** Read + parse every snippet file under the configured folder (recursive).
 *  Unreadable / invalid files are skipped; never throws. */
export async function loadSnippets(vault: Pick<Vault, "getFiles" | "read">): Promise<Snippet[]> {
  const cache = snippetCacheFor(vault);
  const out: Snippet[] = [];
  for (const file of snippetFiles(vault)) {
    const cached = cache.get(file.path);
    if (
      cached !== undefined &&
      file.mtime !== undefined &&
      file.size !== undefined &&
      cached.mtime === file.mtime &&
      cached.size === file.size
    ) {
      if (cached.snippet !== null) out.push(cached.snippet);
      continue;
    }
    let content: string;
    try {
      content = await vault.read(file.path);
    } catch {
      continue;
    }
    const snippet = parseSnippetFile(file.path, content);
    if (snippet !== null) out.push(snippet);
    if (file.mtime !== undefined && file.size !== undefined) {
      cache.set(file.path, { mtime: file.mtime, size: file.size, snippet });
    }
  }
  return out;
}

export interface ExpandedSnippet {
  /** expanded body without the placeholders */
  text: string;
  /** final cursor offset from the start of `text` */
  cursor: number;
}

/**
 * Expand a snippet body: `$SELECTION` → selected text (literal), `$0` → cursor
 * landing point (first occurrence wins; later ones are dropped; absent → end).
 * Single-pass manual scan, so placeholder-looking text inside the selection is
 * never re-expanded.
 */
export function expandSnippet(body: string, selection = ""): ExpandedSnippet {
  let text = "";
  let cursor: number | null = null;
  let last = 0;
  for (const m of body.matchAll(/\$(SELECTION|0)/g)) {
    const at = m.index ?? 0;
    text += body.slice(last, at);
    if (m[1] === "SELECTION") {
      text += selection;
    } else if (cursor === null) {
      cursor = text.length;
    }
    last = at + m[0].length;
  }
  text += body.slice(last);
  return { text, cursor: cursor === null ? text.length : cursor };
}

/**
 * Pure trigger test: `;` + trigger chars at line start or after whitespace
 * (so `foo;bar` never fires). Suppressed inside an open `[[` wikilink, which
 * belongs to the wikilink completion. Returns the query without the `;`.
 */
export function snippetTrigger(before: string): { query: string } | null {
  const m = TRIGGER_AT.exec(before);
  if (!m) return null;
  if (before.lastIndexOf("[[") > before.lastIndexOf("]]")) return null;
  return { query: m[2].slice(1) };
}

/** Candidate snippets for a query: empty → all, sorted by trigger; otherwise
 *  fuzzy-ranked by trigger (same ranking as the slash / tag sources). */
export function snippetCandidates(snippets: readonly Snippet[], query: string): Snippet[] {
  if (query === "") return [...snippets].sort((a, b) => a.trigger.localeCompare(b.trigger));
  const ranked: Array<{ snippet: Snippet; score: number }> = [];
  for (const snippet of snippets) {
    const m = fuzzyMatch(query, snippet.trigger);
    if (m) ranked.push({ snippet, score: m.score });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((r) => r.snippet);
}
