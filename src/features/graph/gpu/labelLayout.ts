/**
 * Label placement for the GPU graph overlay (pure, testable).
 *
 * The label pass used to draw every selected label at a fixed offset, so dense
 * areas turned into a stack of unreadable text. Placement now happens here:
 * candidates arrive in priority order (hovered / selected / anchor first, then
 * whatever the level-of-detail pass ranked) and a label is only kept while its
 * box does not collide with a box already placed. Long labels wrap onto a
 * second line and are ellipsised instead of running under their neighbours.
 *
 * No DOM and no canvas: text width comes in as a `measure` callback, so the
 * cases below run under Node and the view supplies `ctx.measureText`.
 */

/** One candidate label, already projected to screen space. */
export interface LabelCandidate {
  /** node index, passed back untouched */
  index: number;
  text: string;
  /** screen-space anchor: the node centre in CSS pixels */
  sx: number;
  sy: number;
}

/** Measures one line of text in CSS pixels. */
export type LabelMeasure = (text: string) => number;

export interface PlacedLabel {
  index: number;
  lines: string[];
  /** box left edge in CSS pixels */
  x: number;
  /** box top edge in CSS pixels */
  y: number;
  w: number;
  h: number;
}

export interface LabelLayoutOptions {
  viewport: { width: number; height: number };
  measure: LabelMeasure;
  /** px per line */
  lineHeight: number;
  /** px available per line before wrapping */
  maxWidth: number;
  /** hard cap on lines per label (the rest is ellipsised) */
  maxLines: number;
  /** horizontal gap between the anchor and the box */
  offsetX?: number;
  /** collision padding around every placed box */
  gap?: number;
}

const ELLIPSIS = "…";

/**
 * Split `text` into at most `maxLines` lines no wider than `maxWidth`.
 *
 * Words are split on spaces; a single word wider than the line is hard-broken
 * on characters so one long token cannot push the box off screen. When the text
 * does not fit, the last kept line ends in an ellipsis.
 */
export function wrapLabel(
  text: string,
  measure: LabelMeasure,
  maxWidth: number,
  maxLines: number,
): string[] {
  const trimmed = text.trim();
  if (!trimmed || maxLines <= 0 || maxWidth <= 0) return [];
  if (measure(trimmed) <= maxWidth) return [trimmed];

  const words = trimmed.split(/\s+/);
  const lines: string[] = [];
  let idx = 0;
  let truncated = false;

  while (idx < words.length) {
    let line = "";
    while (idx < words.length) {
      const word = words[idx];
      const candidate = line ? `${line} ${word}` : word;
      if (measure(candidate) <= maxWidth) {
        line = candidate;
        idx++;
        continue;
      }
      if (!line) {
        // A single token wider than the line: break it on characters so one
        // long file name cannot push the box off screen.
        let chunk = "";
        let k = 0;
        for (; k < word.length; k++) {
          const next = chunk + word[k];
          if (chunk && measure(next) > maxWidth) break;
          chunk = next;
        }
        const rest = word.slice(k);
        if (rest) words[idx] = rest;
        else idx++;
        line = chunk;
      }
      break;
    }
    if (!line) break;
    lines.push(line);
    if (lines.length >= maxLines) {
      truncated = idx < words.length;
      break;
    }
  }

  if (lines.length === 0) return [];
  if (!truncated) return lines;

  // Text was dropped → mark the final line, keeping it inside maxWidth.
  let last = lines[lines.length - 1];
  while (last.length > 0 && measure(last + ELLIPSIS) > maxWidth) {
    last = last.slice(0, -1);
  }
  lines[lines.length - 1] = last ? last + ELLIPSIS : ELLIPSIS;
  return lines;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function overlaps(a: Box, b: Box, gap: number): boolean {
  return !(
    a.x + a.w + gap <= b.x ||
    b.x + b.w + gap <= a.x ||
    a.y + a.h + gap <= b.y ||
    b.y + b.h + gap <= a.y
  );
}

function inside(box: Box, viewport: { width: number; height: number }): boolean {
  return (
    box.x + box.w > 0 &&
    box.y + box.h > 0 &&
    box.x < viewport.width &&
    box.y < viewport.height
  );
}

/**
 * Keep labels in priority order, dropping any that would overlap one already
 * placed or that falls entirely outside the viewport. The returned boxes are
 * ready to fill line by line.
 */
export function placeLabels(
  candidates: readonly LabelCandidate[],
  opts: LabelLayoutOptions,
): PlacedLabel[] {
  const { viewport, measure, lineHeight, maxWidth, maxLines } = opts;
  const offsetX = opts.offsetX ?? 6;
  const gap = opts.gap ?? 2;

  const placed: PlacedLabel[] = [];
  const boxes: Box[] = [];

  for (const candidate of candidates) {
    const lines = wrapLabel(candidate.text, measure, maxWidth, maxLines);
    if (lines.length === 0) continue;

    const w = Math.max(...lines.map((line) => measure(line)), 1);
    const h = lines.length * lineHeight;
    const box: Box = {
      x: candidate.sx + offsetX,
      y: candidate.sy - h / 2,
      w,
      h,
    };
    if (!inside(box, viewport)) continue;
    if (boxes.some((other) => overlaps(box, other, gap))) continue;

    boxes.push(box);
    placed.push({ index: candidate.index, lines, x: box.x, y: box.y, w, h });
  }
  return placed;
}
