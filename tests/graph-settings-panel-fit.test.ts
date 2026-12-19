// @vitest-environment jsdom
/**
 * #143: the graph settings panel is an absolutely positioned overlay inside
 * `.graph-view` (position: relative; overflow: hidden). Without a height bound
 * its lower groups (Filters, Groups, Reset) were clipped by the view in any
 * window shorter than the panel content and could not be scrolled to.
 *
 * jsdom does not lay out, so this pins the computed constraints from the real
 * stylesheet: the panel's containing block is `.graph-view`, its height is
 * bounded relative to that block, and the overflow scrolls inside the panel.
 * Real geometry was measured in a browser (see the #143 evidence).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

afterEach(() => {
  document.head.querySelectorAll("[data-testid='graph-css']").forEach((el) => el.remove());
  document.body.innerHTML = "";
});

describe("#143 graph settings panel fits its view", () => {
  it("bounds the panel height to the graph view and scrolls the overflow inside it", () => {
    const style = document.createElement("style");
    style.dataset.testid = "graph-css";
    style.textContent = read("../src/features/graph/graph.scss");
    document.head.append(style);
    document.body.innerHTML = `
      <div class="graph-view">
        <div class="graph-settings-panel" data-testid="graph-settings"></div>
      </div>`;

    const view = document.querySelector(".graph-view")!;
    const panel = document.querySelector(".graph-settings-panel")!;
    // containing block of the absolute panel is the positioned .graph-view
    expect(getComputedStyle(view).position).toBe("relative");
    expect(getComputedStyle(panel).position).toBe("absolute");
    // top offset + bottom margin are subtracted from the containing block height
    expect(getComputedStyle(panel).top).toBe("44px");
    expect(getComputedStyle(panel).maxHeight.replace(/\s+/g, "")).toBe("calc(100%-56px)");
    // a view narrower than the panel (both sidebars open) must not clip its right edge
    expect(getComputedStyle(panel).maxWidth.replace(/\s+/g, "")).toBe("calc(100%-24px)");
    expect(getComputedStyle(panel).overflowY).toBe("auto");
    // a scroll that reaches the panel edge must not chain into the view behind it
    expect(getComputedStyle(panel).getPropertyValue("overscroll-behavior")).toBe("contain");
  });
});
