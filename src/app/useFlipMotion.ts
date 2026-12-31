/**
 * Position-only FLIP transition for tab reorders and pane rearrangements.
 *
 * Reads the previous bounding rect of each `[data-flip-id]` child at every
 * layout commit, then applies an inverse `translate3d` followed by a
 * compositor-only transform transition back to the resting position. Elements
 * whose size changed (live split dragging) are skipped so content is never
 * distorted by scaling, and reduced-motion users get instant relocation.
 */
import { useLayoutEffect, useRef, type RefObject } from "react";

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const FLIP_SELECTOR = "[data-flip-id]";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const GEOMETRY_EPSILON_PX = 1;
const POSITION_EPSILON_PX = 1;
const CLEANUP_FALLBACK_MS = 400;

/** True when the OS or the app asks for motion to be suppressed. */
export function isUiMotionReduced(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return true;
  if (window.matchMedia?.(REDUCED_MOTION_QUERY)?.matches) return true;
  return (
    document.documentElement.dataset.motionReduced === "true" ||
    document.documentElement.dataset.motionIntensity === "off"
  );
}

/** Compute the inverse translation for a moved element, or null when no FLIP applies. */
export function flipDelta(before: Rect, after: Rect): { dx: number; dy: number } | null {
  if (Math.abs(before.w - after.w) > GEOMETRY_EPSILON_PX) return null;
  if (Math.abs(before.h - after.h) > GEOMETRY_EPSILON_PX) return null;
  const dx = before.x - after.x;
  const dy = before.y - after.y;
  if (Math.abs(dx) < POSITION_EPSILON_PX && Math.abs(dy) < POSITION_EPSILON_PX) return null;
  return { dx, dy };
}

const cleanupTimers = new WeakMap<HTMLElement, number>();

function clearFlip(node: HTMLElement): void {
  const timer = cleanupTimers.get(node);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    cleanupTimers.delete(node);
  }
  node.style.transition = "";
  node.style.transform = "";
}

function playFlip(node: HTMLElement, dx: number, dy: number): void {
  clearFlip(node);
  node.style.transition = "none";
  node.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;

  // Wait one painted frame with the inverse transform before releasing it.
  // Double rAF avoids a forced synchronous reflow to flush styles.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!node.isConnected) return;
      node.style.transition =
        "transform var(--ui-motion-duration-normal) var(--ui-motion-ease-standard)";
      node.style.transform = "";
      const finish = () => {
        node.removeEventListener("transitionend", finish);
        clearFlip(node);
      };
      node.addEventListener("transitionend", finish);
      cleanupTimers.set(node, window.setTimeout(finish, CLEANUP_FALLBACK_MS));
    });
  });
}

/** Attach to a stable container that wraps the elements carrying `data-flip-id`.
 *  FLIP only runs when the structural id order changes (tab/pane reorders, open,
 *  close); unrelated re-renders such as status-bar events must not force a
 *  synchronous layout read of every `[data-flip-id]` element on each keystroke. */
export function useFlipMotion<T extends HTMLElement>(ref: RefObject<T | null>): void {
  const rects = useRef(new Map<string, Rect>());
  const structure = useRef<string | null>(null);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll<HTMLElement>(FLIP_SELECTOR));
    const suppressed =
      isUiMotionReduced() || document.body.dataset.motionDragging === "true";
    let signature = "";
    for (const node of nodes) {
      const id = node.dataset.flipId;
      if (!id) continue;
      signature += `${id.length}:${id};`;
      if (suppressed) clearFlip(node);
    }
    if (suppressed) {
      // Reduced motion / live dragging: clear any pending FLIP transition but
      // leave the structural signature and baseline rects untouched. Recording
      // the signature here and wiping the baseline would make the post-
      // suppression commit early-return against an empty baseline, so the next
      // structural change would lack before-rectangles and skip the FLIP.
      return;
    }
    if (signature === structure.current) return;
    structure.current = signature;

    const next = new Map<string, Rect>();
    for (const node of nodes) {
      const id = node.dataset.flipId;
      if (!id) continue;
      const box = node.getBoundingClientRect();
      const rect: Rect = { x: box.left, y: box.top, w: box.width, h: box.height };
      next.set(id, rect);
      const before = rects.current.get(id);
      if (!before) continue;
      const delta = flipDelta(before, rect);
      if (delta) playFlip(node, delta.dx, delta.dy);
    }
    rects.current = next;
  });
}
