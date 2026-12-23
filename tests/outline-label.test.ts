/**
 * Outline label display: headings that carry inline HTML anchors
 * (`## <span id="ch-1"></span>〇 篇题…` — targets for [x](#ch-1) TOC links)
 * must read as the visible heading text in the outline, not as raw HTML.
 * The metadata heading text stays raw (exact [[note#heading]] matching).
 */
import { describe, expect, it } from "vitest";
import { outlineLabel } from "@features/outline/outlineRows";

describe("outlineLabel — heading display text", () => {
  it("strips inline HTML anchor spans from heading text", () => {
    expect(outlineLabel('<span id="ch-1"></span>〇 篇题与版本说明')).toBe("〇 篇题与版本说明");
  });

  it("strips paired / self-closing tags and HTML comments", () => {
    expect(outlineLabel("1<sup>st</sup> note")).toBe("1st note");
    expect(outlineLabel("<!-- c -->Title<br/>")).toBe("Title");
  });

  it("leaves prose comparisons and plain headings alone", () => {
    expect(outlineLabel("1 < 2 > 0 rules")).toBe("1 < 2 > 0 rules");
    expect(outlineLabel("📚 一、第三方版权作品")).toBe("📚 一、第三方版权作品");
  });

  it("falls back to the raw text when stripping leaves nothing", () => {
    expect(outlineLabel('<span id="x"></span>')).toBe('<span id="x"></span>');
  });
});