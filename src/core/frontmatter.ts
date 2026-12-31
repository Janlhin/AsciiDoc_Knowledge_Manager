/**
 * Shared YAML frontmatter fence detection (issue #425).
 *
 * A closing fence is a line that, after stripping trailing whitespace
 * (including `\r` for CRLF files), equals EXACTLY `---` or `...`. A prefix
 * match on `\n---` would mistake Markdown rules like `----` or `---abc` for a
 * fence and swallow the whole body into frontmatter. Core (index, properties,
 * reading view) and the Obsidian compat layer all use this one detector.
 */

/** True when one full line (without its terminating `\n`) is a frontmatter fence. */
export function isFrontmatterFence(line: string): boolean {
  const trimmed = line.trimEnd();
  return trimmed === "---" || trimmed === "...";
}

export interface FrontmatterClose {
  /** Offset where the closing fence line starts (body end, without its preceding `\n`). */
  bodyTo: number;
  /** Offset just after the closing fence line (including its `\n`, if present). */
  to: number;
}

/**
 * Find the first closing fence at/after `from` within `content.slice(0, limit)`.
 * `from` is the offset just after the opening `---\n` line. Returns null when
 * no strict closing fence appears inside the prefix (e.g. properties' 20k cap).
 */
export function findFrontmatterClose(
  content: string,
  from: number,
  limit: number = content.length,
): FrontmatterClose | null {
  const end = Math.min(limit, content.length);
  let pos = from;
  while (pos < end) {
    const nl = content.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl >= end ? end : nl;
    if (isFrontmatterFence(content.slice(pos, lineEnd))) {
      return { bodyTo: pos, to: nl !== -1 && nl < end ? nl + 1 : end };
    }
    if (nl === -1 || nl >= end) break;
    pos = nl + 1;
  }
  return null;
}
