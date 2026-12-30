/**
 * Common reading-view / export entry for the optional RST and Djot formats
 * (issue #266). Both renderers share their parser with the metadata indexer
 * (`parseRst` / `parseDjot`), so no second syntax interpretation can drift.
 */
import { formatOfPath } from "./parsers/indexable";
import { renderDjotToHtml } from "./parsers/djot";
import { renderRstToHtml } from "./parsers/rst";

/** True for `.rst` / `.djot` documents; `.adoc` / `.md` / `.txt` stay untouched. */
export function isRstDjotPath(path: string): boolean {
  const fmt = formatOfPath(path);
  return fmt === "rst" || fmt === "djot";
}

/** Render an optional-format document to sanitized HTML. Never routes to
 *  markdown-it or Asciidoctor.js. */
export function renderRstDjotPreview(
  source: string,
  path: string,
  resolveLink?: (target: string) => string | null,
): string {
  const fmt = formatOfPath(path);
  if (fmt === "rst") return renderRstToHtml(source, resolveLink);
  if (fmt === "djot") return renderDjotToHtml(source, resolveLink);
  return "";
}
