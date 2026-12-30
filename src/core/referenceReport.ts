/**
 * T-070: vault-wide three-state reference report (charter §5.1, D-14 A / D-15 A).
 *
 * Pure rule engine, no I/O, no app singletons: the runner reads the notes and
 * injects the resolvers (mirrors `docAudit.ts`). This engine deliberately does
 * NOT reuse the doc-audit category semantics — it reports the three charter
 * states directly, one entry per source location, for the independent
 * "reference check" panel.
 *
 * Scope (A5): anchor existence is judged against the target document's model.
 * A present anchor resolves; a missing anchor on a complete, exact model is
 * reported as `anchor-missing` (distinct from a missing file — the graph edge
 * still follows the resolved path). An incomplete/approximate model stays
 * `unresolved` (`incomplete-target`) and is never confirmed missing. PR #135
 * adds explicit `[[id]]`/`[#id]` anchor detection and a separate `subpath`
 * field on links. `.txt` files only appear as targets — their own bodies are
 * never scanned for refs.
 */
import {
  buildDocIndex,
  parseXref,
  resolveInclude,
  resolveXref,
  type DocIndex,
} from "./docsAsCode";
import type { AntoraIndex } from "./antora";
import { formatOfPath } from "./parsers/indexable";
import { stripHeadingText } from "./metadata";
import {
  classifyReferenceStatus,
  includeEscapesVaultRoot,
  type AnchorCheck,
  type RefStatusReason,
} from "./referenceStatus";
import type { LinkRef, LinkRefStatus, NoteMetadata } from "./types";

/** Document formats the panel can filter by. txt never produces outgoing links. */
export type RefFormat = "md" | "adoc" | "txt" | "rst" | "djot";

export interface ReferenceEntry {
  /** Source vault-relative path. */
  path: string;
  /** 1-based source line (recorded at parse time). */
  sourceLine: number;
  /** Raw target as written in the source. */
  target: string;
  alias?: string;
  /** Raw anchor/subpath after the `#`, when the link carries one. */
  subpath?: string;
  kind: LinkRef["kind"];
  syntax?: LinkRef["syntax"];
  status: LinkRefStatus;
  reason: RefStatusReason;
  /** 0-based char offset in the original content (jump target). */
  from: number;
  to: number;
  /** Trimmed, truncated source line for the panel. */
  excerpt?: string;
}

export interface ReferenceReportNote {
  path: string;
  content: string;
  meta: Pick<
    NoteMetadata,
    "links" | "frontmatter" | "anchors" | "conditions" | "headings" | "attributeUses"
  >;
}

export interface ReferenceReportEnv {
  /** Resolve a LinkRef by its kind (wikilink vs markdown), bound to the index. */
  resolveByKind: (link: LinkRef, fromPath: string) => string | null;
  /** Every vault path (indexable files). Required for the adoc xref / include
   *  rules; without it adoc references fall back to the Markdown resolver. */
  files?: ReadonlyArray<string>;
  antora?: AntoraIndex;
}

export interface ReferenceReport {
  entries: ReferenceEntry[];
  filesScanned: number;
  byStatus: Record<LinkRefStatus, number>;
  byFormat: Record<RefFormat, number>;
  /** A5: entries grouped by classifier reason, including the new
   *  `anchor-missing` / `incomplete-target` buckets. */
  byReason: Record<RefStatusReason, number>;
}

const EXTERNAL_SCHEME = /^(?:https?|mailto|tel|ftp|data|file|javascript):/i;

function isExternalOrAnchor(target: string): boolean {
  return EXTERNAL_SCHEME.test(target) || target.startsWith("#") || target.startsWith("//");
}

function formatOf(path: string): RefFormat {
  return formatOfPath(path);
}

/** Split a raw target into its path part and trailing anchor, if any. */
function splitAnchor(raw: string): { pathPart: string; anchor: string } {
  const hash = raw.indexOf("#");
  if (hash < 0) return { pathPart: raw, anchor: "" };
  return { pathPart: raw.slice(0, hash), anchor: raw.slice(hash + 1).trim() };
}

/** Explicit AsciiDoc anchors: `[[block-id]]` and `[#block-id]`. */
const ADOC_BLOCK_ANCHOR = /\[\[([^\]]+)\]\]/g;
const ADOC_ATTR_ANCHOR = /\[#([^\]]+)\]/g;

/** Percent-decode an anchor, falling back to the raw text on a malformed escape. */
function decodeAnchor(anchor: string): string {
  try {
    return decodeURIComponent(anchor);
  } catch {
    return anchor;
  }
}

/** Does the target note expose `anchor` — as a heading title or an explicit id? */
function anchorExists(target: ReferenceReportNote, anchor: string): boolean {
  const decoded = decodeAnchor(anchor);
  const wanted = decoded.toLowerCase();
  const headings = target.meta.headings ?? [];
  const byTitle = headings.some(
    (h) => h.text.toLowerCase() === wanted || stripHeadingText(h.text) === stripHeadingText(decoded),
  );
  if (byTitle) return true;

  const explicit = new Set<string>();
  for (const m of target.content.matchAll(ADOC_BLOCK_ANCHOR)) explicit.add(m[1].trim().toLowerCase());
  for (const m of target.content.matchAll(ADOC_ATTR_ANCHOR)) explicit.add(m[1].trim().toLowerCase());
  // Optional RST / Djot exact block anchors (`.. _id:`, `{#id}`, `:id=...`).
  for (const a of target.meta.anchors ?? []) {
    if (!a.conditional && a.exact) explicit.add(a.id.toLowerCase());
  }
  return explicit.has(wanted);
}

/** 1-based line number of a char offset; fallback for hydrated metadata that
 *  predates T-070 (new parses carry `sourceLine` already). */
function lineOfOffset(content: string, offset: number): number {
  let line = 1;
  const end = Math.max(0, Math.min(offset, content.length));
  for (let i = 0; i < end; i += 1) {
    if (content[i] === "\n") line += 1;
  }
  return line;
}

function excerptAt(content: string, from: number): string {
  const start = content.lastIndexOf("\n", Math.max(0, from - 1)) + 1;
  let end = content.indexOf("\n", from);
  if (end < 0) end = content.length;
  return content.slice(start, end).trim().slice(0, 120);
}

const EMPTY_STATUS: Record<LinkRefStatus, number> = { resolved: 0, broken: 0, "anchor-missing": 0, unresolved: 0 };
const EMPTY_FORMAT: Record<RefFormat, number> = { md: 0, adoc: 0, txt: 0, rst: 0, djot: 0 };
const EMPTY_REASON: Record<RefStatusReason, number> = {
  missing: 0,
  ambiguous: 0,
  attribute: 0,
  rejected: 0,
  dynamic: 0,
  anchor: 0,
  "anchor-missing": 0,
  "incomplete-target": 0,
};

/** Does the target record this anchor? Non-conditional explicit/block anchors
 *  match by id; headings match by text (case-insensitive + strip pass). Anchors
 *  inside a conditional block are "possible" only and never confirm presence. */
function anchorRecordedIn(target: NoteMetadata, anchor: string): boolean {
  // PR #135: anchors in raw targets may be percent-encoded (`#Marked%20Section`).
  const sub = decodeAnchor(anchor.trim());
  if (!sub) return false;
  const lower = sub.toLowerCase();
  for (const a of target.anchors ?? []) {
    if (a.conditional) continue;
    if (a.id.toLowerCase() === lower) return true;
  }
  const stripped = stripHeadingText(sub);
  for (const h of target.headings) {
    if (h.text.toLowerCase() === lower) return true;
    if (stripHeadingText(h.text) === stripped) return true;
  }
  return false;
}

/** A4 `complete` gate: decidable conditions, no unresolved attribute use, every
 *  include resolved and inside the vault root. */
function targetModelComplete(
  target: NoteMetadata,
  index: DocIndex | null,
  antora?: AntoraIndex,
): boolean {
  const conditions = target.conditions ?? [];
  if (conditions.some((c) => c.state === "unknown")) return false;
  const uses = target.attributeUses ?? [];
  if (uses.some((u) => u.value === undefined)) return false;
  if (index !== null) {
    for (const link of target.links) {
      if (link.syntax !== "include") continue;
      if (includeEscapesVaultRoot(target.path, link.target)) return false;
      const res = resolveInclude(link.target, target.path, index, antora);
      if (res.status !== "resolved") return false;
    }
  }
  return true;
}

/** Assemble the pure-function anchor verdict for one reference. */
function buildAnchorCheck(
  target: NoteMetadata | undefined,
  anchor: string,
  index: DocIndex | null,
  antora?: AntoraIndex,
): AnchorCheck | undefined {
  if (!anchor.trim()) return undefined;
  if (!target) return { anchor, exists: null, targetComplete: false, exactModel: false };
  const exists = anchorRecordedIn(target, anchor);
  const complete = targetModelComplete(target, index, antora);
  const anchors = target.anchors ?? [];
  // Tier 1 anchors are exact:false; only an exact-source model may confirm absence.
  const exactModel = anchors.length > 0 && anchors.every((a) => a.exact);
  return { anchor, exists, targetComplete: complete, exactModel };
}

/** Build the vault-wide three-state reference report. Pure. */
export function buildReferenceReport(
  notes: readonly ReferenceReportNote[],
  env: ReferenceReportEnv,
): ReferenceReport {
  const index: DocIndex | null = env.files !== undefined ? buildDocIndex(env.files) : null;
  const entries: ReferenceEntry[] = [];
  const seen = new Set<string>();
  const byStatus = { ...EMPTY_STATUS };
  const byFormat = { ...EMPTY_FORMAT };
  const byReason = { ...EMPTY_REASON };
  const metaByPath = new Map<string, NoteMetadata>(notes.map((n) => [n.path, n.meta as NoteMetadata]));
  const noteByPath = new Map<string, ReferenceReportNote>(notes.map((n) => [n.path, n]));

  for (const note of notes) {
    const { path, content, meta } = note;
    for (const link of meta.links) {
      const raw = link.target.trim();
      if (!raw || isExternalOrAnchor(raw)) continue;

      // One record per source location: the same offset reached through two
      // parse paths must not appear twice. Different offsets (a wikilink and a
      // markdown link on their own lines) are two legitimate locations.
      const dedupeKey = `${path}\u0000${link.from}\u0000${link.to}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const syntax = link.syntax;
      const isInclude = syntax === "include";
      const isXref = syntax === "xref" || syntax === "xref-short";
      // `link:` is a URL/href macro, not an xref: route it through the product's
      // own resolver (`resolveByKind` → `resolveMarkdownLink` for adoc `kind`),
      // which percent-decodes, normalizes root/relative paths and falls back to
      // basename / attachment lookup — identical to click-to-open and getGraph().
      const docResolution =
        index !== null && (isInclude || isXref || (syntax === "link-macro" && env.antora !== undefined))
          ? isInclude
            ? resolveInclude(raw, path, index, env.antora)
            : resolveXref(raw, path, index, env.antora)
          : null;

      const byKindPath = env.resolveByKind(link, path);
      let resolvedPath: string | null;
      let effectiveDocResolution = docResolution;
      if (isInclude) {
        // Includes keep file-relative build semantics (no basename guessing).
        resolvedPath = docResolution?.path ?? byKindPath;
        if (docResolution && docResolution.status !== "resolved" && byKindPath !== null) {
          effectiveDocResolution = null;
        }
      } else if (syntax === "link-macro") {
        const antoraPath =
          byKindPath === null && docResolution?.status === "resolved" ? (docResolution.path ?? null) : null;
        resolvedPath = byKindPath ?? antoraPath;
        effectiveDocResolution = null;
      } else if (docResolution && docResolution.status === "resolved" && docResolution.path) {
        resolvedPath = docResolution.path;
      } else if (byKindPath !== null) {
        // Never call a target `broken` when the product's own resolver opens an
        // existing file for it (bare filename in a sibling folder, `./` / `../`
        // forms handled by resolveMarkdownLink, etc.). Anchor gate still applies.
        resolvedPath = byKindPath;
        effectiveDocResolution = null;
      } else {
        resolvedPath = null;
      }

      // A5: inject the anchor verdict against the target document's model.
      const parsed = parseXref(raw);
      let anchorCheck: AnchorCheck | undefined;
      if (parsed.anchor) {
        const targetPath = parsed.anchorOnly ? path : (resolvedPath ?? docResolution?.path ?? null);
        const targetMeta = targetPath
          ? (metaByPath.get(targetPath) as NoteMetadata | undefined)
          : (note.meta as NoteMetadata);
        anchorCheck = buildAnchorCheck(targetMeta, parsed.anchor, index, env.antora);
      }

      const escapesRoot = isInclude ? includeEscapesVaultRoot(path, raw) : false;
      let { status, reason } = classifyReferenceStatus({
        target: raw,
        resolvedPath,
        docResolution: effectiveDocResolution,
        includeEscapesRoot: escapesRoot,
        anchorCheck,
      });

      // File resolved, but the referenced anchor/heading is not in that file.
      // This is distinct from a missing file: the edge still points at a real
      // note, so the graph keeps the plain edge (its broken flag follows a
      // null resolved path only).
      const anchor = link.subpath || splitAnchor(raw).anchor;
      if (status === "resolved" && anchor && resolvedPath !== null) {
        const target = noteByPath.get(resolvedPath);
        if (target && !anchorExists(target, anchor)) {
          status = "anchor-missing";
          reason = "anchor";
        }
      }

      seenStatus(byStatus, status);
      seenFormat(byFormat, formatOf(path));
      byReason[reason] += 1;

      entries.push({
        path,
        sourceLine: link.sourceLine ?? lineOfOffset(content, link.from),
        target: raw,
        alias: link.alias || undefined,
        subpath: link.subpath || undefined,
        kind: link.kind,
        syntax,
        status,
        reason,
        from: link.from,
        to: link.to,
        excerpt: excerptAt(content, link.from),
      });
    }
  }

  entries.sort((a, b) => a.path.localeCompare(b.path) || a.sourceLine - b.sourceLine || a.from - b.from);
  return { entries, filesScanned: notes.length, byStatus, byFormat, byReason };
}

function seenStatus(counts: Record<LinkRefStatus, number>, status: LinkRefStatus): void {
  counts[status] += 1;
}

function seenFormat(counts: Record<RefFormat, number>, format: RefFormat): void {
  counts[format] += 1;
}
