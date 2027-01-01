/**
 * Issue #482 — duplicate anchor check.
 *
 * `NoteMetadata.anchors` (AsciiDoc Tier 1 scan) records every explicit
 * `[[id]]`, block id and `anchor:id[]` per file. When the SAME id appears more
 * than once in one file, `xref:file.adoc#id[]` silently resolves to the first
 * occurrence — the reference looks valid but points at the wrong place.
 *
 * Pure helpers only: no I/O, no app singletons. `scanDuplicateAnchors` takes
 * the live `MetadataIndex` shape (`getAll()`), `findDuplicateAnchorsInNote`
 * backs the doc-audit `duplicate-anchor` rule, and `findDuplicateAnchors`
 * groups any metadata list by path then by id.
 */
import type { AnchorRef } from "./types";

/** Minimal shape of one metadata entry for anchor scanning. */
export interface AnchorScanSource {
  path: string;
  anchors?: ReadonlyArray<AnchorRef>;
}

/** One occurrence of a duplicated anchor id inside a file. */
export interface DuplicateAnchorOccurrence {
  /** 1-based source line recorded at parse time. */
  line: number;
  /** 0-based character offset of the anchor in the file. */
  from: number;
}

/** One id that occurs more than once in the same file. */
export interface DuplicateAnchor {
  path: string;
  id: string;
  /** Total active occurrences in this file (always >= 2). */
  count: number;
  /** 1-based line of the first occurrence. */
  firstLine: number;
  /** Every occurrence, in document order. */
  occurrences: DuplicateAnchorOccurrence[];
}

/**
 * Duplicate ids within a single note, in document order of first occurrence.
 *
 * - Anchors inside an `ifdef`/`ifndef`/`ifeval` scope that Tier 1 could not
 *   confirm active (`conditional: true`) are excluded: they are only *possible*
 *   anchors and never act as confirmed targets, so counting them would report
 *   phantom duplicates.
 * - Ids compare case-sensitively, matching how `xref:file#id[]` resolves.
 */
export function findDuplicateAnchorsInNote(
  path: string,
  anchors: ReadonlyArray<AnchorRef> | undefined,
): DuplicateAnchor[] {
  if (anchors === undefined || anchors.length < 2) return [];
  const groups = new Map<string, AnchorRef[]>();
  for (const anchor of anchors) {
    if (anchor.conditional === true) continue;
    const group = groups.get(anchor.id);
    if (group === undefined) groups.set(anchor.id, [anchor]);
    else group.push(anchor);
  }
  const out: DuplicateAnchor[] = [];
  for (const [id, group] of groups) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.from - b.from || a.line - b.line);
    out.push({
      path,
      id,
      count: sorted.length,
      firstLine: sorted[0].line,
      occurrences: sorted.map((a) => ({ line: a.line, from: a.from })),
    });
  }
  return out.sort(
    (a, b) =>
      a.occurrences[0].from - b.occurrences[0].from ||
      a.occurrences[0].line - b.occurrences[0].line ||
      a.id.localeCompare(b.id),
  );
}

/** Scan a metadata list (`MetadataIndex.getAll()` or any equivalent): anchors
 *  are grouped by path, then counted per id within each file. */
export function findDuplicateAnchors(metas: Iterable<AnchorScanSource>): DuplicateAnchor[] {
  const out: DuplicateAnchor[] = [];
  for (const meta of metas) {
    out.push(...findDuplicateAnchorsInNote(meta.path, meta.anchors));
  }
  return out.sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.occurrences[0].from - b.occurrences[0].from ||
      a.id.localeCompare(b.id),
  );
}

/** Convenience entry point for the live index: scans `metadata.getAll()`. */
export function scanDuplicateAnchors(index: {
  getAll(): ReadonlyArray<AnchorScanSource>;
}): DuplicateAnchor[] {
  return findDuplicateAnchors(index.getAll());
}
