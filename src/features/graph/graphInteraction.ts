/**
 * Pure helpers for the CPU graph's keyboard navigation and focus geometry.
 *
 * No DOM singletons, no rendering — these are unit-testable off the Tauri
 * runtime. The canvas itself is one focusable element; arrow keys walk the
 * visible node set by projection, Tab/Shift+Tab step by stable id order and stop
 * at either end, and the caller owns activation (open / locate) and Escape clearing.
 */

/** Minimal node shape the focus geometry needs (graph coords). */
export interface FocusableNode {
  id: string;
  x?: number | null;
  y?: number | null;
}

export type FocusDirection = "up" | "down" | "left" | "right";

const DIRECTIONS: Record<FocusDirection, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

/**
 * True when the event target is a text entry, control or focusable widget that
 * owns its own keyboard shortcuts. The canvas must not hijack arrows / Enter /
 * Tab while the user is typing in the folder search box, a settings-panel
 * input, a colour group query, or a focused menu button.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""]',
    )
  ) {
    return true;
  }
  // Buttons / links / menu items own Space/Enter activation; leave them alone.
  if (target.closest("button, a, [role='button'], [role='menuitem']")) return true;
  return false;
}

function position(n: FocusableNode): { x: number; y: number } {
  return { x: n.x ?? 0, y: n.y ?? 0 };
}

/** Centroid of the given nodes (graph coords); empty input → the origin. */
export function centroid(nodes: readonly FocusableNode[]): { x: number; y: number } {
  if (nodes.length === 0) return { x: 0, y: 0 };
  let x = 0;
  let y = 0;
  for (const n of nodes) {
    const p = position(n);
    x += p.x;
    y += p.y;
  }
  return { x: x / nodes.length, y: y / nodes.length };
}

/**
 * Pick the next focusable node for a directional step.
 *
 * Projection onto the direction axis ranks candidates; perpendicular distance
 * breaks ties. Candidates behind the current node are only considered when
 * nothing lies ahead, so pressing "right" never walks the user backwards.
 */
export function pickFocusDirection(
  nodes: readonly FocusableNode[],
  current: FocusableNode | null,
  dir: FocusDirection,
): FocusableNode | null {
  if (nodes.length === 0) return null;
  const v = DIRECTIONS[dir];
  const from = current ? position(current) : centroid(nodes);

  let best: FocusableNode | null = null;
  let bestScore = -Infinity;
  let bestPerp = Infinity;
  let fallback: FocusableNode | null = null;
  let fallbackDist = Infinity;

  for (const n of nodes) {
    if (current && n.id === current.id) continue;
    const p = position(n);
    const dx = p.x - from.x;
    const dy = p.y - from.y;
    const proj = dx * v.x + dy * v.y;
    const perp = Math.abs(dx * -v.y + dy * v.x);
    const dist = Math.hypot(dx, dy);
    if (proj > 0) {
      // Rank by projection first, then closeness perpendicular to the ray.
      if (proj > bestScore || (Math.abs(proj - bestScore) < 1e-6 && perp < bestPerp)) {
        best = n;
        bestScore = proj;
        bestPerp = perp;
      }
    } else if (dist < fallbackDist) {
      fallback = n;
      fallbackDist = dist;
    }
  }
  return best ?? fallback;
}

/**
 * Stable next/previous node in id order (Tab / Shift+Tab).
 *
 * Returns null past either end (WCAG 2.1.2): the caller leaves the event
 * unprevented so the browser moves focus out of the canvas instead of trapping
 * keyboard users in a node ring.
 */
export function pickTabStep(
  nodes: readonly FocusableNode[],
  current: FocusableNode | null,
  forward: boolean,
): FocusableNode | null {
  if (nodes.length === 0) return null;
  const sorted = [...nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const idx = current ? sorted.findIndex((n) => n.id === current.id) : -1;
  if (idx < 0) return sorted[forward ? 0 : sorted.length - 1];
  const next = idx + (forward ? 1 : -1);
  if (next < 0 || next >= sorted.length) return null;
  return sorted[next];
}
