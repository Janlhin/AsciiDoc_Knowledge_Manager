/**
 * Issue #379 — AsciiDoc `:attr:` document header as a properties source.
 *
 * The index parser (`core/parsers/asciidoc.ts`) already computes
 * `adocAttributes`, but that map mixes header declarations with body overrides
 * and loses authored key casing / line spans. This module owns the header-only
 * view plus byte-preserving single-splice edit builders, mirroring the R22
 * `core/properties.ts` contract for YAML frontmatter:
 *
 * - only the leading AsciiDoc header is parsed (optional `= Title`, blank
 *   lines, `//` comments, `:attr:` lines, `:attr!:` unset lines and
 *   `ifdef/ifndef/ifeval/endif` directives); the first body line ends it;
 * - conditional directives and unset lines are OPAQUE rows (read-only, never
 *   rewritten) — no conditional evaluation is attempted (issue non-goal);
 * - every edit builder returns ONE splice on a single `:attr:` line; all other
 *   bytes (line endings, comments, conditionals, body) stay verbatim;
 * - `adocAttributeHeaderAsProperties` (default true) independently disables
 *   treating `:attr:` header lines as properties.
 */
import { Store } from "./store";
import { isAsciiDocPath } from "./parsers/asciidoc";
import { findFrontmatterClose } from "./frontmatter";
import type { ParsedProperties, PropertyEdit, PropertyEntry, PropertyValue } from "./properties";

const SETTING_KEY = "geode.adocAttributeHeaderAsProperties";

function readBool(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "true";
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

/** Treat `.adoc` document header `:attr:` lines as panel properties. Default ON. */
export const adocAttributeHeaderAsProperties = new Store<boolean>(
  readBool(SETTING_KEY, true),
);

export function setAdocAttributeHeaderAsProperties(on: boolean): void {
  adocAttributeHeaderAsProperties.set(on);
  persistBool(SETTING_KEY, on);
}

/** True only when `path` is an `.adoc` file AND the feature switch is ON. */
export function isAdocPropertiesEnabled(path?: string): boolean {
  return path !== undefined && isAsciiDocPath(path) && adocAttributeHeaderAsProperties.get();
}

const ADOC_ATTR_RE = /^:([A-Za-z0-9_-]+):(.*)$/;
const ADOC_UNSET_RE = /^:([A-Za-z0-9_-]+)!\s*:$/;
const ADOC_TITLE_RE = /^=\s+.+$/;
const ADOC_COND_RE = /^(?:ifdef|ifndef|ifeval)::/;
const ADOC_ENDIF_RE = /^endif::/;
const BAD_VALUE_RE = /[\n\r\u2028\u2029]/;

/** Exact line spans including their original line ending (LF/CRLF/none). */
interface AdocLine {
  from: number;
  to: number;
  text: string;
  eol: string;
}

export interface ParsedAdocProperties extends ParsedProperties {
  /** offset where the header ends (insertion point for new attributes) */
  headerEnd: number;
}

function splitLines(content: string): AdocLine[] {
  const lines: AdocLine[] = [];
  let pos = 0;
  while (pos < content.length) {
    const nl = content.indexOf("\n", pos);
    if (nl === -1) {
      lines.push({ from: pos, to: content.length, text: content.slice(pos), eol: "" });
      break;
    }
    const cr = nl > pos && content.charCodeAt(nl - 1) === 13;
    lines.push({
      from: pos,
      to: nl + 1,
      text: content.slice(pos, cr ? nl - 1 : nl),
      eol: cr ? "\r\n" : "\n",
    });
    pos = nl + 1;
  }
  return lines;
}

function hasYamlFrontmatter(content: string): boolean {
  if (!content.startsWith("---")) return false;
  const firstLineEnd = content.indexOf("\n");
  if (firstLineEnd === -1 || content.slice(0, firstLineEnd).trim() !== "---") return false;
  return findFrontmatterClose(content, firstLineEnd + 1) !== null;
}

/** Parse the leading AsciiDoc header regardless of the panel setting. */
function parseAdocHeader(content: string): ParsedAdocProperties | null {
  if (hasYamlFrontmatter(content)) return null;

  const entries: PropertyEntry[] = [];
  let seenTitle = false;
  let headerEnd = 0;
  let lastEol = "\n";
  for (const line of splitLines(content)) {
    const text = line.text;
    if (text.trim() === "" || text.startsWith("//")) continue;
    if (!seenTitle && ADOC_TITLE_RE.test(text)) {
      seenTitle = true;
      continue;
    }
    const attr = ADOC_ATTR_RE.exec(text);
    if (attr) {
      entries.push({
        key: attr[1],
        value: attr[2].trim() === "" ? null : attr[2].trim(),
        from: line.from,
        to: line.to,
      });
      headerEnd = line.to;
      lastEol = line.eol || lastEol;
      continue;
    }
    if (ADOC_UNSET_RE.test(text) || ADOC_COND_RE.test(text) || ADOC_ENDIF_RE.test(text)) {
      entries.push({
        key: "",
        value: null,
        from: line.from,
        to: line.to,
        opaque: true,
        raw: content.slice(line.from, line.to),
      });
      headerEnd = line.to;
      lastEol = line.eol || lastEol;
      continue;
    }
    break; // first body line ends the header
  }
  return { entries, from: 0, to: headerEnd, headerEnd };
}

/** Parse the leading AsciiDoc header. Returns null when the file carries a YAML
 *  frontmatter block (so YAML wins) or when the feature switch is OFF. */
export function parseAdocProperties(
  content: string,
  path = "header.adoc",
): ParsedAdocProperties | null {
  if (!isAdocPropertiesEnabled(path)) return null;
  return parseAdocHeader(content);
}

/** Header attributes as a prototype-safe field map (authored casing, first wins). */
export function adocHeaderFields(content: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  const parsed = parseAdocHeader(content);
  if (!parsed) return out;
  const seen = new Set<string>();
  for (const e of parsed.entries) {
    if (e.opaque || e.key === "") continue;
    const lower = e.key.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out[e.key] = e.value === null ? "" : String(e.value);
  }
  return out;
}

/** Lowercased header attribute names — used by the audit rule (case-insensitive).
 *  Returns null when the file carries a YAML frontmatter block (YAML wins, the
 *  audit rule then falls back to the frontmatter fields instead of producing
 *  false "missing title" positives for hybrid YAML+`.adoc` documents). */
export function adocHeaderAttributeNames(content: string): Set<string> | null {
  const parsed = parseAdocHeader(content);
  if (!parsed) return null;
  const names = new Set<string>();
  for (const e of parsed.entries) {
    if (!e.opaque && e.key !== "") names.add(e.key.toLowerCase());
  }
  return names;
}

function isAdocKey(key: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(key);
}

function valueText(value: PropertyValue): string | null {
  if (value === null) return "";
  const raw = Array.isArray(value) ? value.join(", ") : String(value);
  return BAD_VALUE_RE.test(raw) ? null : raw;
}

function serializeAdocLine(key: string, value: PropertyValue, eol: string): string | null {
  const text = valueText(value);
  if (text === null) return null;
  return `:${key}:${text === "" ? "" : ` ${text}`}${eol}`;
}

function findVisible(entries: readonly PropertyEntry[], key: string): number {
  const lower = key.toLowerCase();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e.opaque && e.key !== "" && e.key.toLowerCase() === lower) return i;
  }
  return -1;
}

function eolOf(content: string, entry: PropertyEntry): string {
  if (entry.to === 0 || content.charCodeAt(entry.to - 1) !== 10) return "";
  return entry.to >= 2 && content.charCodeAt(entry.to - 2) === 13 ? "\r\n" : "\n";
}

/** Round-trip guard: the serialized `:key: value` line must re-parse as the same single entry. */
function lineRoundTrips(line: string, key: string, value: PropertyValue): boolean {
  const parsed = parseAdocHeader(line);
  if (!parsed || parsed.entries.length !== 1) return false;
  const e = parsed.entries[0];
  if (e.opaque || e.key.toLowerCase() !== key.toLowerCase()) return false;
  const expected = value === null ? "" : Array.isArray(value) ? value.join(", ") : String(value);
  return (e.value ?? "") === expected;
}

export function buildSetAdocAttribute(
  content: string,
  key: string,
  value: PropertyValue,
  path?: string,
): PropertyEdit | null {
  if (!isAdocPropertiesEnabled(path)) return null;
  const parsed = parseAdocProperties(content, path);
  if (!parsed || !isAdocKey(key)) return null;
  const idx = findVisible(parsed.entries, key);
  if (idx !== -1) {
    const entry = parsed.entries[idx];
    if (entry.opaque) return null;
    const eol = eolOf(content, entry);
    const insert = serializeAdocLine(entry.key, value, eol);
    if (insert === null || !lineRoundTrips(insert, entry.key, value)) return null;
    return { from: entry.from, to: entry.to, insert };
  }
  const eol = parsed.headerEnd < content.length ? "\n" : "";
  const insert = serializeAdocLine(key, value, eol);
  if (insert === null || !lineRoundTrips(insert, key, value)) return null;
  return { from: parsed.headerEnd, to: parsed.headerEnd, insert };
}

export function buildRenameAdocAttribute(
  content: string,
  key: string,
  newKey: string,
  path?: string,
): PropertyEdit | null {
  if (!isAdocPropertiesEnabled(path) || !isAdocKey(newKey)) return null;
  const parsed = parseAdocProperties(content, path);
  if (!parsed) return null;
  const idx = findVisible(parsed.entries, key);
  if (idx === -1) return null;
  const entry = parsed.entries[idx];
  if (entry.opaque) return null;
  const lower = newKey.toLowerCase();
  for (let i = 0; i < parsed.entries.length; i++) {
    if (i === idx) continue;
    const k = parsed.entries[i].key;
    if (k !== "" && k.toLowerCase() === lower) return null;
  }
  // key starts right after the leading ':' — value bytes are untouched
  return { from: entry.from + 1, to: entry.from + 1 + entry.key.length, insert: newKey };
}

export function buildRemoveAdocAttribute(
  content: string,
  key: string,
  path?: string,
): PropertyEdit | null {
  if (!isAdocPropertiesEnabled(path)) return null;
  const parsed = parseAdocProperties(content, path);
  if (!parsed) return null;
  const idx = findVisible(parsed.entries, key);
  if (idx === -1) return null;
  const entry = parsed.entries[idx];
  if (entry.opaque) return null;
  return { from: entry.from, to: entry.to, insert: "" };
}

/** Clear all visible header attributes in one splice, preserving opaque rows. */
export function buildClearAdocAttributes(content: string, path?: string): PropertyEdit | null {
  if (!isAdocPropertiesEnabled(path)) return null;
  const parsed = parseAdocProperties(content, path);
  if (!parsed) return null;
  const visible = parsed.entries.filter((e) => !e.opaque && e.key !== "");
  if (visible.length === 0) return null;
  const from = visible[0].from;
  const to = visible[visible.length - 1].to;
  let insert = "";
  let pos = from;
  for (const entry of visible) {
    if (entry.from > pos) insert += content.slice(pos, entry.from);
    pos = entry.to;
  }
  if (to > pos) insert += content.slice(pos, to);
  return { from, to, insert };
}
