// @vitest-environment jsdom
/**
 * A11 regression: restricted-preview passthrough neutralizer.
 *
 * Pure state-machine cases cover block boundaries, code/example/comment
 * preservation, math blocks and inline macros. Integration cases render
 * through the real Asciidoctor pipeline in both restricted and default mode,
 * and the export path reuses the same sanitizer.
 */
import { describe, expect, it } from "vitest";
import { restrictAdocPassthrough } from "@core/adocPassthrough";
import { renderAsciiDocPreview, renderAsciiDocForExport } from "@core/asciidoctorPreview";

describe("restrictAdocPassthrough — block state machine", () => {
  it("converts a ++++ passthrough block into a four-dot literal block", () => {
    const source = [
      "= Doc",
      "",
      "++++",
      "<style>body{position:fixed}</style>",
      "++++",
      "",
    ].join("\n");
    const out = restrictAdocPassthrough(source);
    expect(out).toContain("....\n<style>body{position:fixed}</style>\n....");
    expect(out).not.toContain("++++");
  });

  it("preserves code, example and dollar fences verbatim", () => {
    const source = [
      "----",
      "* [ ] this list stays code",
      "----",
      "....",
      "pass:[<a href='x'>y</a>]",
      "....",
      "$$$$",
      "++++",
      "$$$$",
    ].join("\n");
    expect(restrictAdocPassthrough(source)).toBe(source);
  });

  it("skips block comments and line comments", () => {
    const source = [
      "////",
      "pass:[<script>alert(1)</script>]",
      "////",
      "// pass:[line comment stays]",
    ].join("\n");
    expect(restrictAdocPassthrough(source)).toBe(source);
  });

  it("keeps [stem]/[latexmath]/[asciimath] delimited blocks untouched", () => {
    const source = [
      "[stem]",
      "++++",
      "sqrt(4) = 2",
      "++++",
      "",
      "[latexmath]",
      "++++",
      "e^{i\\pi} + 1 = 0",
      "++++",
    ].join("\n");
    expect(restrictAdocPassthrough(source)).toBe(source);
  });

  it("escapes inline pass:[] macros and +++ passthrough", () => {
    const source = "see pass:[<b>bold</b>] and +++<i>italic</i>+++ here";
    const out = restrictAdocPassthrough(source);
    expect(out).toContain("pass\\:[<b>bold</b>]");
    expect(out).toContain("\\+\\+\\+<i>italic</i>\\+\\+\\+");
  });

  it("escapes all pass: substitution-list variants, not just pass:[]", () => {
    const source = [
      "pass:[<b>a</b>]",
      "pass:q[<b>b</b>]",
      "pass:a[<b>c</b>]",
      "pass:c[<b>d</b>]",
      "pass:q,a[<b>e</b>]",
      "pass:quotes,foo-bar[<b>f</b>]",
      "pass\\:q[<b>already escaped</b>]",
    ].join(" ");
    const out = restrictAdocPassthrough(source);
    expect(out).toContain("pass\\:[<b>a</b>]");
    expect(out).toContain("pass\\:q[<b>b</b>]");
    expect(out).toContain("pass\\:a[<b>c</b>]");
    expect(out).toContain("pass\\:c[<b>d</b>]");
    expect(out).toContain("pass\\:q,a[<b>e</b>]");
    expect(out).toContain("pass\\:quotes,foo-bar[<b>f</b>]");
    expect(out).toContain("pass\\:q[<b>already escaped</b>]");
    expect(out).not.toMatch(/(?<!\\)pass:[a-z]/);
  });

  it("does not mutate the input string", () => {
    const source = "++++\nraw html\n++++\npass:[x]";
    const snapshot = source;
    restrictAdocPassthrough(source);
    expect(source).toBe(snapshot);
  });
});

describe("restricted preview — render pipeline", () => {
  it("renders a ++++ payload as literal text; no active style tag", async () => {
    const source = [
      "= Poc",
      "",
      "++++",
      "<style>.evil{position:fixed}</style>",
      "++++",
      "",
    ].join("\n");
    const restricted = await renderAsciiDocPreview(source, {
      forceInPage: true,
      skipCache: true,
      restrict: true,
    });
    expect(restricted.html).not.toContain("<style");
    // The raw markup survives as visible literal text inside the literal block.
    expect(restricted.html).toContain("position:fixed");

    // Default mode (restrict off) keeps the prior permissive behavior: the
    // pass-through still reaches the sanitizer, which strips the tag itself.
    const relaxed = await renderAsciiDocPreview(source, {
      forceInPage: true,
      skipCache: true,
    });
    expect(relaxed.html).not.toContain("<style");
  });

  it("neutralizes inline pass:[] and +++ passthrough in restricted mode", async () => {
    const source = "= Poc\n\npass:[<a href='javascript:alert(1)'>click</a>] +++<script>x</script>+++\n";
    const restricted = await renderAsciiDocPreview(source, {
      forceInPage: true,
      skipCache: true,
      restrict: true,
    });
    expect(restricted.html).not.toContain("<script");
    // Any surviving anchor must not carry a dangerous scheme attribute.
    const host = document.createElement("div");
    host.innerHTML = restricted.html;
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(/^(javascript|vbscript|data|file|blob|about):/i.test(a.getAttribute("href") ?? "")).toBe(false);
    }
  });

  it("neutralizes inline pass:q[...] / pass:a[...] variants in restricted mode", async () => {
    const source = "= Poc\n\npass:q[<b>RAW</b>] pass:a[<i>ATTR</i>] pass:q,a[<u>MORE</u>]\n";
    const restricted = await renderAsciiDocPreview(source, {
      forceInPage: true,
      skipCache: true,
      restrict: true,
    });
    expect(restricted.html).not.toContain("<b>RAW</b>");
    expect(restricted.html).not.toContain("<i>ATTR</i>");
    expect(restricted.html).not.toContain("<u>MORE</u>");
    expect(restricted.html).toContain("pass\\:q[");
    expect(restricted.html).toContain("pass\\:a[");
    expect(restricted.html).toContain("pass\\:q,a[");
  });
});

describe("restricted preview — export alignment", () => {
  it("exported HTML carries no script, inline handler or javascript: URL", async () => {
    const source = [
      "= Poc",
      "",
      "++++",
      "<script>alert(1)</script>",
      "++++",
      "",
      "pass:[<a href='javascript:alert(1)'>click</a>]",
    ].join("\n");
    const html = await renderAsciiDocForExport(source, {
      forceInPage: true,
      restrict: true,
    });
    expect(html).not.toContain("<script");
    expect(html).not.toMatch(/\son\w+\s*=/i);
    const host = document.createElement("div");
    host.innerHTML = html;
    for (const a of Array.from(host.querySelectorAll("a"))) {
      expect(/^(javascript|vbscript|data|file|blob|about):/i.test(a.getAttribute("href") ?? "")).toBe(false);
    }
  });
});
