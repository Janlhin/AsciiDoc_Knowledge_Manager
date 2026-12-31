/**
 * A4: AsciiDoc Tier 1 semantic model — anchors, conditions, attribute traces
 * and preserved include macro attributes (review doc §A4).
 *
 * These pin the honest boundaries:
 *  - explicit anchors `[[id]]` / `[#id]` / `anchor:id[]` are recorded with line
 *    numbers; Tier 1 marks them `exact: false` (no Asciidoctor id algorithm);
 *  - ifdef/ifndef/ifeval are scanned into a condition stack with
 *    active/inactive/unknown states; expressions are never statically evaluated;
 *  - body attribute lines and `:attr!:` unset are traced; undefined `{attr}`
 *    references leave a use record;
 *  - include macro attributes (tag/tags/lines/leveloffset) are preserved;
 *  - links/anchors inside fenced code are not scanned;
 *  - unknown-conditional content is NOT dropped from the index.
 */
import { describe, expect, it } from "vitest";
import { parseAsciiDoc } from "@core/parsers/asciidoc";

describe("A4 explicit anchors", () => {
  it("records standalone [[id]], block [#id] and anchor:id[] with line numbers", () => {
    const content = [
      "= Doc",
      "",
      "[[explicit-one]]",
      "[#block-id, role=x]",
      "See anchor:macro-id[] here.",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    const byId = Object.fromEntries(meta.anchors!.map((a) => [a.id, a]));
    expect(byId["explicit-one"]).toMatchObject({
      kind: "explicit", line: 3, exact: false,
    });
    expect(byId["block-id"]).toMatchObject({ kind: "block", line: 4, exact: false });
    expect(byId["macro-id"]).toMatchObject({ kind: "block", line: 5, exact: false });
    // Tier 1 never claims exact matching.
    expect(meta.anchors!.every((a) => a.exact === false)).toBe(true);
  });

  it("does not treat [[...]] as a wiki link", () => {
    const meta = parseAsciiDoc("doc.adoc", "[[explicit-one]]\n");
    expect(meta.links).toEqual([]);
  });
});

describe("A4 condition stack", () => {
  it("marks a defined ifdef active, an undefined one unknown, ifeval unknown", () => {
    const content = [
      ":theme: dark",
      "",
      "ifdef::theme[]",
      "active body",
      "endif::[]",
      "",
      "ifndef::missing-attr[]",
      "unknown body",
      "endif::[]",
      "",
      "ifeval::[1 > 0]",
      "ifeval body",
      "endif::[]",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    const [ifdef, ifndef, ifeval] = meta.conditions!;
    expect(ifdef).toMatchObject({ kind: "ifdef", expression: "theme", state: "active", line: 3 });
    expect(ifndef).toMatchObject({ kind: "ifndef", expression: "missing-attr", state: "unknown", line: 7 });
    expect(ifeval).toMatchObject({ kind: "ifeval", expression: "1 > 0", state: "unknown", line: 11 });
  });

  it("tags anchors inside an unknown/inactive conditional block as conditional", () => {
    const content = [
      "ifdef::missing-attr[]",
      "[[hidden-anchor]]",
      "endif::[]",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    const anchor = meta.anchors!.find((a) => a.id === "hidden-anchor");
    // The anchor is still recorded (not dropped), but flagged conditional.
    expect(anchor).toBeDefined();
    expect(anchor!.conditional).toBe(true);
  });

  it("does not drop links sitting in an unknown conditional block", () => {
    const content = [
      "ifdef::missing-attr[]",
      "xref:other.adoc[Link]",
      "endif::[]",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.links.map((l) => l.target)).toContain("other.adoc");
  });
});

describe("A4 attribute traces", () => {
  it("records body attribute lines and unset :attr!: traces", () => {
    const content = [
      "= Doc",
      ":header-attr: yes",
      "",
      ":body-attr: body value",
      ":body-attr!:",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.adocAttributes).toMatchObject({ "header-attr": "yes" });
    expect(meta.adocAttributes).not.toHaveProperty("body-attr");
    expect(meta.unsetAttributes).toContain("body-attr");
  });

  it("records an undefined {attr} reference without substituting it", () => {
    const content = "xref:{undefined-attr}[No]\n";
    const meta = parseAsciiDoc("doc.adoc", content);
    const use = meta.attributeUses!.find((u) => u.name === "undefined-attr");
    expect(use).toBeDefined();
    expect(use!.value).toBeUndefined();
    // The unresolved placeholder survives into the recorded target.
    expect(meta.links[0].target).toBe("{undefined-attr}");
  });

  it("substitutes a header-defined attribute and records its value", () => {
    const content = [":target: other.adoc", "", "xref:{target}[Go]"].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.links[0].target).toBe("other.adoc");
    const use = meta.attributeUses!.find((u) => u.name === "target");
    expect(use!.value).toBe("other.adoc");
  });
});

describe("body attribute substitution and condition evaluation", () => {
  it("substitutes a body-defined attribute in every macro and records its value", () => {
    const content = [
      "= Doc",
      "",
      "Intro text.",
      "",
      ":target: chapter.adoc",
      "xref:{target}[Go]",
      "link:{target}[Open]",
      "include::{target}[]",
      "<<{target},Short>>",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.links.map((l) => l.target)).toEqual([
      "chapter.adoc",
      "chapter.adoc",
      "chapter.adoc",
      "chapter.adoc",
    ]);
    expect(meta.attributeUses!.filter((u) => u.name === "target").map((u) => u.value)).toEqual([
      "chapter.adoc",
      "chapter.adoc",
      "chapter.adoc",
      "chapter.adoc",
    ]);
    expect(meta.adocAttributes).toMatchObject({ target: "chapter.adoc" });
  });

  it("evaluates ifdef/ifndef against body-defined attributes and unset", () => {
    const content = [
      "Intro text.",
      ":target: chapter.adoc",
      "ifdef::target[]",
      "ifdef::other[]",
      "ifndef::target[]",
      "endif::[]",
      "endif::[]",
      "endif::[]",
      ":target!:",
      "ifdef::target[]",
      "endif::[]",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.conditions!.map((c) => c.state)).toEqual(["active", "unknown", "inactive", "unknown"]);
  });

  it("respects line order: undefined before declaration, resolved after, undefined after unset", () => {
    const content = [
      "= Doc",
      "",
      "xref:{target}[Before]",
      ":target: chapter.adoc",
      "xref:{target}[After]",
      ":target!:",
      "xref:{target}[Unset]",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.links.map((l) => l.target)).toEqual(["{target}", "chapter.adoc", "{target}"]);
    expect(meta.attributeUses!.filter((u) => u.name === "target").map((u) => u.value)).toEqual([
      undefined,
      "chapter.adoc",
      undefined,
    ]);
    expect(meta.adocAttributes).not.toHaveProperty("target");
  });

  it("lets a body attribute override a header attribute from that line onward", () => {
    const content = [
      ":target: first.adoc",
      "",
      "xref:{target}[First]",
      ":target: second.adoc",
      "xref:{target}[Second]",
      "ifdef::target[]",
      "endif::[]",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.links.map((l) => l.target)).toEqual(["first.adoc", "second.adoc"]);
    expect(meta.conditions![0].state).toBe("active");
    expect(meta.adocAttributes).toMatchObject({ target: "second.adoc" });
  });

  it("keeps attributeUses values consistent with adocAttributes", () => {
    const content = [
      "Intro text.",
      ":header: h",
      ":body: value",
      "Uses {body} and {header} and {missing}.",
    ].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    for (const use of meta.attributeUses!) {
      expect(use.value).toBe(meta.adocAttributes[use.name.toLowerCase()]);
    }
    expect(meta.attributeUses!.find((u) => u.name === "body")?.value).toBe("value");
  });
});

describe("A4 include macro preservation", () => {
  it("keeps tag/tags/lines/leveloffset attributes on the include edge", () => {
    const content =
      "include::partial.adoc[tag=foo, tags=a;b, lines=1..10, leveloffset=+1]\n";
    const meta = parseAsciiDoc("doc.adoc", content);
    const inc = meta.links.find((l) => l.syntax === "include");
    expect(inc?.target).toBe("partial.adoc");
    expect(inc?.macroAttrs).toMatchObject({
      tag: "foo",
      tags: "a;b",
      lines: "1..10",
      leveloffset: "+1",
    });
  });

  it("does not scan an include:: inside a fenced listing block", () => {
    const content = ["----", "include::secret.adoc[tag=x]", "----", ""].join("\n");
    const meta = parseAsciiDoc("doc.adoc", content);
    expect(meta.links).toEqual([]);
  });
});

describe("A4 backward compatibility", () => {
  it("returns empty trace arrays for a plain document", () => {
    const meta = parseAsciiDoc("plain.adoc", "= Plain\n\nbody\n");
    expect(meta.anchors).toEqual([]);
    expect(meta.conditions).toEqual([]);
    expect(meta.attributeUses).toEqual([]);
    expect(meta.unsetAttributes).toEqual([]);
    expect(meta.adocAttributes).toEqual({});
  });
});
