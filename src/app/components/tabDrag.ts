import { createContext } from "react";
import type * as React from "react";

/* ---------------- tab drag & drop plumbing ---------------- */

/** MIME type used to mark tab drags so foreign drags (files, text) are ignored. */
const TAB_MIME = "application/geode-tab";

type DropZone = "left" | "right" | "top" | "bottom" | "center";

interface TabDragState {
  draggingTabId: string | null;
  setDraggingTabId: (id: string | null) => void;
}

const TabDragContext = createContext<TabDragState>({
  draggingTabId: null,
  setDraggingTabId: () => {},
});

function isTabDrag(e: React.DragEvent): boolean {
  return e.dataTransfer.types.includes(TAB_MIME);
}

/** Map a pointer position inside an element to one of the 5 drop zones (25% edge bands). */
function zoneFromEvent(e: React.DragEvent<HTMLElement>): DropZone {
  const r = e.currentTarget.getBoundingClientRect();
  const x = (e.clientX - r.left) / Math.max(r.width, 1);
  const y = (e.clientY - r.top) / Math.max(r.height, 1);
  if (x < 0.25) return "left";
  if (x > 0.75) return "right";
  if (y < 0.25) return "top";
  if (y > 0.75) return "bottom";
  return "center";
}

export { TAB_MIME, TabDragContext, isTabDrag, zoneFromEvent };
export type { DropZone, TabDragState };
