// @vitest-environment jsdom
/**
 * #324 keyboard focus geometry for the CPU graph (pure helpers, no Tauri runtime).
 *
 * Arrow-key projection, stable id-order Tab stepping, the editable-target
 * exemption and the cluster centroid used to spawn entering nodes on a
 * mode / filter switch. Component-level navigation lives in graph-keyboard.test.tsx.
 */
import { describe, expect, it } from "vitest";
import {
  centroid,
  isEditableTarget,
  pickFocusDirection,
  pickTabStep,
  type FocusableNode,
} from "../src/features/graph/graphInteraction";

const node = (id: string, x = 0, y = 0): FocusableNode => ({ id, x, y });

describe("centroid", () => {
  it("falls back to the origin for an empty set", () => {
    expect(centroid([])).toEqual({ x: 0, y: 0 });
  });

  it("averages node positions", () => {
    expect(centroid([node("a", 0, 0), node("b", 10, 20)])).toEqual({ x: 5, y: 10 });
  });
});

describe("isEditableTarget", () => {
  it("ignores non-element targets", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({} as EventTarget)).toBe(false);
  });

  it("exempts text entry fields and their descendants", () => {
    for (const tag of ["input", "textarea", "select"]) {
      const el = document.createElement(tag);
      expect(isEditableTarget(el)).toBe(true);
      // A control's inner descendant still resolves to the editable control.
      const inner = document.createElement("span");
      el.appendChild(inner);
      expect(isEditableTarget(inner)).toBe(true);
    }
    const rich = document.createElement("div");
    rich.setAttribute("contenteditable", "true");
    expect(isEditableTarget(rich)).toBe(true);
    const richOpen = document.createElement("div");
    richOpen.setAttribute("contenteditable", "");
    expect(isEditableTarget(richOpen)).toBe(true);
  });

  it("exempts buttons, links and menu items (they own Enter/Space)", () => {
    expect(isEditableTarget(document.createElement("button"))).toBe(true);
    expect(isEditableTarget(document.createElement("a"))).toBe(true);
    const item = document.createElement("div");
    item.setAttribute("role", "menuitem");
    expect(isEditableTarget(item)).toBe(true);
    const btnRole = document.createElement("div");
    btnRole.setAttribute("role", "button");
    expect(isEditableTarget(btnRole)).toBe(true);
  });

  it("lets plain canvas / container targets through", () => {
    expect(isEditableTarget(document.createElement("div"))).toBe(false);
    expect(isEditableTarget(document.createElement("span"))).toBe(false);
    expect(isEditableTarget(document.createElement("canvas"))).toBe(false);
  });
});

describe("pickFocusDirection", () => {
  const origin = node("cur", 0, 0);

  it("returns null for an empty set", () => {
    expect(pickFocusDirection([], null, "right")).toBeNull();
  });

  it("ranks by projection onto the direction axis", () => {
    const nodes = [node("a", 10, -10), node("b", -5, 2), node("c", 8, 30)];
    expect(pickFocusDirection(nodes, origin, "right")?.id).toBe("a");
    expect(pickFocusDirection(nodes, origin, "left")?.id).toBe("b");
    expect(pickFocusDirection(nodes, origin, "up")?.id).toBe("a");
    expect(pickFocusDirection(nodes, origin, "down")?.id).toBe("c");
  });

  it("does not re-select the current node", () => {
    const nodes = [origin, node("b", -5, 2)];
    expect(pickFocusDirection(nodes, origin, "right")?.id).toBe("b");
  });

  it("prefers a candidate ahead; falls back to the nearest behind only", () => {
    const behind = [node("a", -10, 0), node("b", -3, 4)];
    // Nothing ahead: the closest behind candidate wins instead of returning null.
    expect(pickFocusDirection(behind, origin, "right")?.id).toBe("b");
    const mixed = [node("a", -10, 0), node("b", 5, 0), node("c", -3, 4)];
    expect(pickFocusDirection(mixed, origin, "right")?.id).toBe("b");
  });

  it("breaks ties on perpendicular distance", () => {
    const nodes = [node("a", 10, 1), node("b", 10, 0)];
    expect(pickFocusDirection(nodes, origin, "right")?.id).toBe("b");
  });

  it("starts from the cluster centroid when nothing is focused", () => {
    // Centroid sits at x=0; only the right-hand node is ahead of it.
    const nodes = [node("a", -10, 0), node("b", 10, 0)];
    expect(pickFocusDirection(nodes, null, "right")?.id).toBe("b");
    expect(pickFocusDirection(nodes, null, "left")?.id).toBe("a");
  });
});

describe("pickTabStep", () => {
  it("returns null for an empty set", () => {
    expect(pickTabStep([], null, true)).toBeNull();
  });

  it("steps forward / backward in stable id order", () => {
    const nodes = [node("c"), node("a"), node("b")];
    expect(pickTabStep(nodes, null, true)?.id).toBe("a");
    expect(pickTabStep(nodes, null, false)?.id).toBe("c");
    expect(pickTabStep(nodes, nodes[1], true)?.id).toBe("b");
    expect(pickTabStep(nodes, nodes[2], false)?.id).toBe("a");
    // nodes[1] is "a", the first in id order: Shift+Tab exits rather than wraps.
    expect(pickTabStep(nodes, nodes[1], false)).toBeNull();
  });

  it("returns null at either end so the browser can move focus out of the canvas (#438)", () => {
    const nodes = [node("a"), node("b"), node("c")];
    expect(pickTabStep(nodes, nodes[2], true)).toBeNull();
    expect(pickTabStep(nodes, nodes[0], false)).toBeNull();
    // Interior steps still walk the id-ordered ring.
    expect(pickTabStep(nodes, nodes[1], true)?.id).toBe("c");
    expect(pickTabStep(nodes, nodes[1], false)?.id).toBe("a");
  });

  it("enters the single node from an unfocused canvas, then exits at both ends (#438)", () => {
    const only = [node("a")];
    expect(pickTabStep(only, null, true)?.id).toBe("a");
    expect(pickTabStep(only, null, false)?.id).toBe("a");
    expect(pickTabStep(only, only[0], true)).toBeNull();
    expect(pickTabStep(only, only[0], false)).toBeNull();
  });
});
