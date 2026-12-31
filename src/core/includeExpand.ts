/**
 * A6: include-aware preview expansion.
 *
 * The AsciiDoc renderer runs with `safe: "secure"`, which disables file reads
 * and `include::` resolution — the reading view would otherwise show the
 * include macro line instead of the partial content. This module pre-expands
 * `include::` BEFORE the source reaches the Worker:
 *  - resolves targets with `docsAsCode.resolveInclude` (relative / root-relative
 *    / Antora family rules reused verbatim);
 *  - rejects remote schemes, out-of-jail paths and unresolved targets;
 *  - guards recursion with a canonical-path stack and reports cycles through
 *    `findIncludeCycles`;
 *  - enforces file count / depth / total byte ceilings, never silently truncating;
 *  - applies `tag` / `tags` / `lines` selection; other attributes
 *    (`leveloffset` ...) are left as-is on the marker, not pretended supported.
 *
 * Boundaries (review doc §A6):
 *  - the converter stays `safe: "secure"`; we never open `SafeMode.UNSAFE`;
 *  - expansion is preview/export only; the index keeps recording edges, never
 *    the expanded text;
 *  - this module is pure apart from the injected `read` callback — no Tauri /
 *    singleton access here.
 */
import {
  buildDocIndex,
  findIncludeCycles,
  parseXref,
  resolveInclude,
  type DocIndex,
  type IncludeEdge,
} from "./docsAsCode";
import { includeEscapesVaultRoot } from "./referenceStatus";
import { rewriteAdocImageSources, stripConsumedImagesdir } from "./adocImages";

/** One non-fatal expansion warning, carried back to the preview caller. */
export interface IncludeWarning {
  /** 1-based source line where the include directive sits. */
  line: number;
  message: string;
}

/** Result of pre-expanding one preview source. */
export interface ExpandedSource {
  /** Source with resolved includes inlined (comment markers preserved). */
  text: string;
  /** Vault-relative paths actually inlined, de-duplicated, document order. */
  included: string[];
  /** Warnings for unresolvable / rejected / cyclical / over-limit includes. */
  warnings: IncludeWarning[];
}

export interface ExpandOptions {
  /** Vault-relative path of the source being previewed. */
  fromPath: string;
  /** Current root buffer; omitted callers retain the file-reader fallback. */
  source?: string;
  /** Every vault-relative indexable path, for include resolution. */
  files: ReadonlyArray<string>;
  /** Read a vault-relative file's text (injected by the caller). */
  read: (path: string) => Promise<string>;
  /** Max number of distinct inlined files (default 64). */
  maxFiles?: number;
  /** Max include nesting depth (default 10). */
  maxDepth?: number;
  /** Max total selected include content in UTF-8 bytes (default 2 MiB). */
  maxBytes?: number;
}

const DEFAULT_MAX_FILES = 64;
const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const INCLUDE = /^include::([^\[]*)\[(.*)\]\s*$/;
/** Same fence rule as the Tier 1 parser: verbatim blocks keep their text verbatim. */
const VERBATIM_FENCE = /^(\/{4}|-{4,}|\.{4,}|\+{4,}|\${4})$/;

interface SourceLine {
  text: string;
  start: number;
}

function splitLines(content: string): SourceLine[] {
  const out: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) !== 10) continue;
    const end = i > start && content.charCodeAt(i - 1) === 13 ? i - 1 : i;
    out.push({ text: content.slice(start, end), start });
    start = i + 1;
  }
  out.push({ text: content.slice(start), start });
  return out;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Parse `tag=foo, tags=a;b, lines=1..10` macro attributes into a map. */
function parseIncludeAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim().toLowerCase();
    let v = part.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) attrs[k] = v;
  }
  return attrs;
}

/**
 * `lines=1..10` / `lines=1;3..5`: 1-based inclusive line ranges.
 *
 * Ranges are clamped to `lines.length` and prechecked against the remaining
 * byte budget before the index Set is built, so a hostile `lines=1..100000000`
 * can never allocate a Set proportional to the declared range. Returns `null`
 * when the selection cannot fit in `maxSelectedBytes` (joining `k` lines costs
 * at least `k - 1` separator bytes, so `k > maxSelectedBytes + 1` always overflows).
 */
function selectByLines(lines: string[], spec: string, maxSelectedBytes: number): string | null {
  const lineCount = lines.length;
  const maxKeep = Math.min(lineCount, Math.max(0, Math.floor(maxSelectedBytes)) + 1);
  // Clamp every range to the file's actual line count and merge overlaps, so
  // the distinct index count is known before any Set is constructed.
  const ranges: Array<[number, number]> = [];
  for (const part of spec.split(";")) {
    const r = part.trim();
    if (!r) continue;
    const range = r.split("..");
    const a = Number(range[0]);
    if (Number.isNaN(a)) continue;
    const start = Math.max(1, Math.ceil(a));
    if (start > lineCount) continue;
    let end = start;
    if (range.length > 1) {
      const b = Number(range[1]);
      if (Number.isNaN(b)) continue;
      end = Math.min(lineCount, Math.floor(b));
      if (start > end) continue;
    }
    ranges.push([start - 1, end - 1]);
  }
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of ranges) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  let count = 0;
  for (const [lo, hi] of merged) count += hi - lo + 1;
  if (count > maxKeep) return null;

  const keep = new Set<number>();
  for (const [lo, hi] of merged) {
    for (let i = lo; i <= hi; i += 1) keep.add(i);
  }
  return lines.filter((_, i) => keep.has(i)).join("\n");
}

/** `tag=foo` / `tags=a;b`: content between `// tag::x[]` and `// end::x[]`. */
function selectByTags(lines: string[], tags: string[]): string {
  const out: string[] = [];
  for (const tag of tags) {
    const startRe = new RegExp(`^// tag::${escapeRe(tag)}\\[\\]`);
    const endRe = new RegExp(`^// end::${escapeRe(tag)}\\[\\]`);
    const start = lines.findIndex((l) => startRe.test(l));
    if (start < 0) continue;
    const end = lines.findIndex((l, i) => i > start && endRe.test(l));
    out.push(...lines.slice(start + 1, end >= 0 ? end : lines.length));
  }
  return out.join("\n");
}

/** Apply tag/tags/lines selection to the included content; `null` means over byte budget. */
function applySelection(
  content: string,
  attrs: Record<string, string>,
  maxSelectedBytes: number,
): string | null {
  const lines = splitLines(content).map((l) => l.text);
  if (attrs.lines) return selectByLines(lines, attrs.lines, maxSelectedBytes);
  const tagsSpec = attrs.tags ?? attrs.tag;
  if (tagsSpec) {
    const tags = tagsSpec.split(";").map((s) => s.trim()).filter(Boolean);
    return selectByTags(lines, tags);
  }
  return content;
}

interface ExpandState {
  opts: ExpandOptions;
  index: DocIndex;
  included: string[];
  includedSet: Set<string>;
  warnings: IncludeWarning[];
  edges: IncludeEdge[];
  bytesUsed: number;
}

async function expandText(
  content: string,
  path: string,
  depth: number,
  stack: string[],
  state: ExpandState,
): Promise<string> {
  // A6: image targets in this file resolve against the file's own directory,
  // not the root document. Rewrite before the converter sees the source.
  const lines = splitLines(rewriteAdocImageSources(content, path));
  const out: string[] = [];
  let inBlock = false;
  let blockChar = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].text;
    const sourceLine = i + 1;
    const delim = VERBATIM_FENCE.exec(line);
    if (delim) {
      const ch = delim[1];
      if (!inBlock) {
        inBlock = true;
        blockChar = ch;
      } else if (blockChar === ch) {
        inBlock = false;
        blockChar = "";
      }
      out.push(line);
      continue;
    }
    if (inBlock) {
      out.push(line);
      continue;
    }

    const inc = INCLUDE.exec(line);
    if (!inc) {
      out.push(line);
      continue;
    }

    const rawTarget = inc[1].trim();
    const attrs = parseIncludeAttrs(inc[2]);
    const parsedTarget = parseXref(rawTarget);
    // Remote / URL targets are rejected outright: this is a local vault, and
    // pulling a remote include in the preview is a supply-chain risk.
    if (parsedTarget.external) {
      state.warnings.push({ line: sourceLine, message: `include 远程地址被拒绝: ${rawTarget}` });
      out.push(line);
      continue;
    }
    const resolution = resolveInclude(rawTarget, path, state.index);

    if (resolution.status !== "resolved" || resolution.path === undefined) {
      state.warnings.push({ line: sourceLine, message: `include 无法解析: ${rawTarget}` });
      out.push(line);
      continue;
    }
    const target = resolution.path;
    if (includeEscapesVaultRoot(path, rawTarget)) {
      state.warnings.push({ line: sourceLine, message: `include 越出仓库根: ${rawTarget}` });
      out.push(line);
      continue;
    }
    // Recursion cycle: the target is already on the current include stack.
    if (stack.includes(target)) {
      state.warnings.push({
        line: sourceLine,
        message: `include 形成环: ${[...stack, target].join(" -> ")}`,
      });
      out.push(line);
      continue;
    }
    if (depth >= (state.opts.maxDepth ?? DEFAULT_MAX_DEPTH)) {
      state.warnings.push({ line: sourceLine, message: `include 超过深度上限，停止展开: ${target}` });
      out.push(line);
      continue;
    }
    if (!state.includedSet.has(target) && state.includedSet.size >= (state.opts.maxFiles ?? DEFAULT_MAX_FILES)) {
      state.warnings.push({ line: sourceLine, message: `include 超过文件数上限，停止展开: ${target}` });
      out.push(line);
      continue;
    }

    let targetRaw: string;
    try {
      targetRaw = await state.opts.read(target);
    } catch {
      state.warnings.push({ line: sourceLine, message: `include 读取失败: ${target}` });
      out.push(line);
      continue;
    }

    const maxBytes = state.opts.maxBytes ?? DEFAULT_MAX_BYTES;
    const selected = applySelection(targetRaw, attrs, maxBytes - state.bytesUsed);
    const selectedBytes = selected === null ? 0 : new TextEncoder().encode(selected).byteLength;
    if (selected === null || state.bytesUsed + selectedBytes > maxBytes) {
      state.warnings.push({ line: sourceLine, message: `include 超过字节上限，停止展开: ${target}` });
      out.push(line);
      continue;
    }

    state.edges.push({ from: path, to: target, target: rawTarget, at: lines[i].start });
    if (!state.includedSet.has(target)) {
      state.includedSet.add(target);
      state.included.push(target);
    }
    state.bytesUsed += selectedBytes;

    out.push(`// include::${rawTarget}[] (expanded)`);
    out.push(await expandText(selected, target, depth + 1, [...stack, target], state));
    out.push(`// end::include[] (${target})`);
  }

  return out.join("\n");
}

/**
 * Pre-expand every resolvable `include::` in the preview source.
 *
 * The injected `read` is the only I/O. Unresolved / rejected / cyclical includes
 * keep their original line and surface a warning; the expansion never throws on
 * a bad target.
 */
export async function expandIncludes(opts: ExpandOptions): Promise<ExpandedSource> {
  const index = buildDocIndex(opts.files);
  const state: ExpandState = {
    opts,
    index,
    included: [],
    includedSet: new Set<string>(),
    warnings: [],
    edges: [],
    bytesUsed: 0,
  };

  const rootRaw = opts.source ?? await opts.read(opts.fromPath);
  // Each file's imagesdir was consumed while rewriting its image targets;
  // removing the declarations prevents a second join after include expansion.
  const text = stripConsumedImagesdir(await expandText(rootRaw, opts.fromPath, 0, [], state));

  // Static cycle report: every cycle reachable from the gathered edges, once.
  for (const cycle of findIncludeCycles(state.edges)) {
    state.warnings.push({ line: 1, message: `include 形成环: ${cycle.join(" -> ")}` });
  }

  return { text, included: state.included, warnings: state.warnings };
}
