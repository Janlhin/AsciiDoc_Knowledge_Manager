/**
 * #428: three image target rewrite failures.
 *  ① a root-absolute target loses its leading `/` when `composeImagesdir`
 *    returns null, so `:imagesdir:` gets prepended by Asciidoctor 4.3.0;
 *  ② greedy `IMAGE_INLINE_RE` swallows every inline macro after the first on a line;
 *  ③ a root `:imagesdir:` is applied a second time to already-rewritten partial images.
 */
import { describe, expect, it } from "vitest";
import { convert } from "@asciidoctor/core";
import { rewriteAdocImageSources, stripConsumedImagesdir } from "@core/adocImages";
import { expandIncludes } from "@core/includeExpand";

async function render(source: string): Promise<string> {
  return String(await convert(source, { safe: "secure" }));
}

function imgSrcs(html: string): string[] {
  return [...html.matchAll(/<img\b[^>]*\bsrc="([^"]*)"/gi)].map((m) => m[1]!);
}

describe("#428 image target rewrite", () => {
  it("① keeps the leading / on a root-absolute target under :imagesdir:", async () => {
    const source = ":imagesdir: images\n\nimage::/assets/logo.png[Logo]\n";
    const rewritten = rewriteAdocImageSources(source, "root.adoc");
    expect(rewritten).toContain("image::/assets/logo.png[Logo]");
    expect(imgSrcs(await render(rewritten))).toEqual(["/assets/logo.png"]);
  });

  it("② rewrites every inline image macro on the same line", async () => {
    const source = "See image:first.png[First] and image:second.png[Second] here.\n";
    const rewritten = rewriteAdocImageSources(source, "partials/intro.adoc");
    expect(rewritten).toContain("image:partials/first.png[First]");
    expect(rewritten).toContain("image:partials/second.png[Second]");
    expect(imgSrcs(await render(rewritten))).toEqual([
      "partials/first.png",
      "partials/second.png",
    ]);
  });

  it("③ does not double-join the root :imagesdir: onto a partial's image", async () => {
    const files: Record<string, string> = {
      "root.adoc": ":imagesdir: images\n\nimage::logo.png[Root]\n\ninclude::partials/intro.adoc[]\n",
      "partials/intro.adoc": "image::logo.png[Partial]\n",
    };
    const expanded = await expandIncludes({
      fromPath: "root.adoc",
      files: Object.keys(files),
      read: async (p) => files[p] ?? "",
    });
    expect(expanded.warnings).toEqual([]);
    const srcs = imgSrcs(await render(expanded.text));
    expect(srcs).toContain("/images/logo.png");
    expect(srcs).toContain("partials/logo.png");
    expect(srcs).not.toContain("images/partials/logo.png");
  });

  it("④ keeps the :imagesdir: declaration an active {imagesdir} target references", () => {
    const source = ":imagesdir: images\n\nimage::{imagesdir}/logo.png[Logo]\n";
    const stripped = stripConsumedImagesdir(source);
    expect(stripped).toContain(":imagesdir: images");
    expect(stripped).toContain("image::{imagesdir}/logo.png[Logo]");
  });

  it("⑤ does not let a {imagesdir} mention in a verbatim block or comment block declarations", () => {
    const source = [
      ":imagesdir: images",
      "",
      "----",
      "image::{imagesdir}/code.png[]",
      "----",
      "",
      "// image::{imagesdir}/comment.png[]",
      "",
      "image::logo.png[Real]",
    ].join("\n");
    const stripped = stripConsumedImagesdir(source);
    expect(stripped).not.toContain(":imagesdir: images");
    expect(stripped).toContain("image::{imagesdir}/code.png[]");
    expect(stripped).toContain("image::{imagesdir}/comment.png[]");
  });

  it("⑥ passes an unresolved non-{imagesdir} placeholder target through untouched", () => {
    const source = ":imagesdir: images\n\nimage::{category}/logo.png[Logo]\n";
    const stripped = stripConsumedImagesdir(source);
    expect(stripped).toContain("image::{category}/logo.png[Logo]");
  });
});
