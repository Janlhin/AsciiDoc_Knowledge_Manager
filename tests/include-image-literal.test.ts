// @vitest-environment jsdom
import { it, expect } from "vitest";
import { renderAsciiDocPreview } from "@core/asciidoctorPreview";
import { expandIncludes } from "@core/includeExpand";
it("does not rewrite an image example inside a literal listing", async () => {
  const source = "----\nimage::logo.png[example]\n----";
  const result = await expandIncludes({ fromPath: "docs/root.adoc", files: ["docs/root.adoc"], read: async () => source });
  expect(result.text).toBe(source);
});
it("control: rebases a real image macro in a nested document", async () => {
  const result = await expandIncludes({ fromPath: "docs/root.adoc", files: ["docs/root.adoc"], read: async () => "image::logo.png[real]" });
  expect(result.text).toBe("image::docs/logo.png[real]");
});

it("keeps literal fences and comments unchanged while rebasing following images", async () => {
  for (const fence of ["----", "....", "////", "$$$$", "-----"]) {
    const literal = `${fence}\r\nimage::logo.png[example]\r\n${fence}\r\n// image:logo.png[comment]`;
    const { rewriteAdocImageSources } = await import("@core/adocImages");
    expect(rewriteAdocImageSources(literal, "docs/root.adoc")).toBe(literal);
    expect(rewriteAdocImageSources(`${literal}\nimage::logo.png[real]`, "docs/root.adoc").endsWith("image::docs/logo.png[real]")).toBe(true);
  }
});

it("preserves an indented literal image example in actual preview", async () => {
 const source = "  image:logo.png[example]";
 const result = await renderAsciiDocPreview(source, {path:"docs/root.adoc",files:["docs/root.adoc"],read:async()=>source,forceInPage:true,skipCache:true});
 expect(result.html).toContain("image:logo.png[example]");
 expect(result.html).not.toContain("docs/logo.png");
});
