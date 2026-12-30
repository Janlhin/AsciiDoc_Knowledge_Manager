/**
 * Reading-view renderer — the markdown-it pipeline itself moved to
 * core/markdown.ts in R6 (the compat MarkdownRenderer shares it); this module
 * keeps the feature-facing surface (renderPreview + task toggling).
 */
import { renderMarkdownToHtml, type RenderMarkdownOptions } from "@core/markdown";

export function renderPreview(
  source: string,
  resolve: (target: string) => string | null,
  opts?: RenderMarkdownOptions,
): string {
  return renderMarkdownToHtml(source, resolve, opts);
}

/** Single-character replacement that flips the checkbox marker on a 0-based
 *  line — the reading-view analogue of `planAdocChecklistToggle`, so checkbox
 *  clicks can go through `DocumentHandle.applyExternalEdits` and inherit its
 *  dirty/checked-save/conflict handling. */
export interface TaskToggleEdit {
  from: number;
  to: number;
  insert: string;
}

/** Pure: build the single-character toggle edit for `line`, or null if the
 *  line is not a task line. R76: the marker is any single non-`]` char
 *  (`[^\]]`, the converged task definition) so clicking a custom-state checkbox
 *  (`[/]`/`[>]`…) toggles it too; flip mirrors format.ts toggleTaskStatus —
 *  done (`x`/`X`) → empty, anything else → done. */
export function planTaskToggle(source: string, line: number): TaskToggleEdit | null {
  const lines = source.split("\n");
  if (line < 0 || line >= lines.length) return null;
  const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([^\]])(\])/.exec(lines[line]);
  if (!m) return null;
  const pre = m[1];
  const mark = m[2];
  return {
    from: pre.length,
    to: pre.length + 1,
    insert: mark === "x" || mark === "X" ? " " : "x",
  };
}

/** Toggle the checkbox marker on a given 0-based line. Returns null if not a task
 *  line (full-string convenience wrapper over `planTaskToggle`). */
export function toggleTaskOnLine(source: string, line: number): string | null {
  const edit = planTaskToggle(source, line);
  if (!edit) return null;
  const lines = source.split("\n");
  const text = lines[line];
  lines[line] = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  return lines.join("\n");
}
