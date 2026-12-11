// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { expandIncludes } from "@core/includeExpand";
import { renderAsciiDocPreview } from "@core/asciidoctorPreview";
const files = { "root.adoc": "Saved version\n\ninclude::part.adoc[]", "part.adoc": "Included text" };
const read = async (path: string) => files[path as keyof typeof files];
describe("combined preview/include review witnesses", () => {
  it("control: renders saved root and included text together", async () => {
    const result = await renderAsciiDocPreview(files["root.adoc"], { path: "root.adoc", files: Object.keys(files), read, forceInPage: true, skipCache: true });
    expect(result.html).toContain("Saved version");
    expect(result.html).toContain("Included text");
    expect(result.warnings).toEqual([]);
  });
  it("renders the supplied unsaved buffer, not the saved root", async () => {
    const result = await renderAsciiDocPreview("Unsaved edit\n\ninclude::part.adoc[]", { path: "root.adoc", files: Object.keys(files), read, forceInPage: true, skipCache: true });
    expect(result.html).toContain("Unsaved edit");
    expect(result.html).not.toContain("Saved version");
  });
  it("allows repeated inclusion of the same file under a distinct-file limit", async () => {
    const content = { "root.adoc": "include::part.adoc[]\ninclude::part.adoc[]", "part.adoc": "repeat" };
    const result = await expandIncludes({ fromPath: "root.adoc", files: Object.keys(content), read: async p => content[p as keyof typeof content], maxFiles: 1 });
    expect(result.warnings).toEqual([]);
    expect(result.text.match(/repeat/g)).toHaveLength(2);
  });
  it("enforces byte budget on Chinese text rather than JS character count", async () => {
    const content = { "root.adoc": "include::part.adoc[]", "part.adoc": "中文" };
    const result = await expandIncludes({ fromPath: "root.adoc", files: Object.keys(content), read: async p => content[p as keyof typeof content], maxBytes: 3 });
    expect(new TextEncoder().encode(content["part.adoc"]).length).toBe(6);
    expect(result.warnings.some(w => w.message.includes("上限"))).toBe(true);
    expect(result.included).toEqual([]);
  });
});

it("accepts an empty root buffer without reading the saved root", async () => {
  const result = await expandIncludes({ fromPath: "root.adoc", source: "", files: ["root.adoc"], read: async () => { throw new Error("root must not be reread"); } });
  expect(result.text).toBe("");
});
it("counts ASCII and supplementary characters at exact UTF-8 boundaries", async () => {
  for (const text of ["abc", "中文", "😀"]) {
    const bytes = new TextEncoder().encode(text).length;
    const opts = { fromPath: "root.adoc", source: "include::part.adoc[]", files: ["root.adoc", "part.adoc"], read: async () => text };
    expect((await expandIncludes({ ...opts, maxBytes: bytes })).warnings).toEqual([]);
    expect((await expandIncludes({ ...opts, maxBytes: bytes - 1 })).included).toEqual([]);
  }
});
it("still rejects a new distinct file and charges repeated content against byte limits", async () => {
  const content = { "a.adoc": "a", "b.adoc": "b" };
  const opts = { fromPath: "root.adoc", files: ["root.adoc", ...Object.keys(content)], read: async (p: string) => content[p as keyof typeof content] };
  const distinct = await expandIncludes({ ...opts, source: "include::a.adoc[]\ninclude::b.adoc[]", maxFiles: 1 });
  expect(distinct.included).toEqual(["a.adoc"]);
  expect(distinct.warnings).toHaveLength(1);
  const repeated = await expandIncludes({ ...opts, source: "include::a.adoc[]\ninclude::a.adoc[]", maxFiles: 1, maxBytes: 1 });
  expect(repeated.warnings).toHaveLength(1);
  expect(repeated.text).toContain("include::a.adoc[]");
});
