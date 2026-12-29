// @vitest-environment jsdom
/**
 * #268 — ODT XML parsing into React-safe text blocks, plus rejection of
 * malicious XML / entity declarations and unsafe style values.
 */
import { describe, expect, it } from "vitest";
import { parseOdt, parseOdtTitle, OdtTooLargeError } from "../src/features/attachment/odtParser";
import { formatPreviewer } from "../src/features/attachment/formatPreview";
import { isIndexable } from "../src/core/parsers/indexable";

const OFFICE = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const STYLE = "urn:oasis:names:tc:opendocument:xmlns:style:1.0";
const TEXT = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const FO = "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0";

const CONTENT = `<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="${OFFICE}" xmlns:style="${STYLE}" xmlns:text="${TEXT}"
  xmlns:table="${TABLE}" xmlns:fo="${FO}" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0">
  <office:automatic-styles>
    <style:style style:name="T1" style:family="text">
      <style:text-properties fo:font-weight="bold" fo:font-style="italic" fo:color="#123456"/>
    </style:style>
    <style:style style:name="Unsafe" style:family="text">
      <style:text-properties fo:color="url(javascript:alert(1))"/>
    </style:style>
    <text:list-style style:name="NumberedList">
      <text:list-level-style-number text:level="1"/>
    </text:list-style>
  </office:automatic-styles>
  <office:body>
    <office:text>
      <text:h text:outline-level="1" text:style-name="T1">Title <text:span text:style-name="Unsafe">here</text:span></text:h>
      <text:p text:style-name="Unsafe">Plain &lt;img src=x onerror=alert(1)&gt; paragraph</text:p>
      <text:list text:style-name="NumberedList">
        <text:list-item><text:p>First</text:p></text:list-item>
        <text:list-item><text:p>Second</text:p></text:list-item>
      </text:list>
      <text:list><text:list-item><text:p>Bullet</text:p></text:list-item></text:list>
      <table:table>
        <table:table-row>
          <table:table-cell><text:p>A</text:p></table:table-cell>
          <table:table-cell><text:p>B</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell table:number-columns-repeated="2"><text:p>C</text:p></table:table-cell>
        </table:table-row>
      </table:table>
      <draw:frame><draw:image xlink:href="Pictures/a.png" xmlns:xlink="http://www.w3.org/1999/xlink"/></draw:frame>
    </office:text>
  </office:body>
</office:document>`;

describe("ODT structure extraction", () => {
  it("extracts headings, paragraphs, lists and tables as plain blocks", () => {
    const doc = parseOdt(CONTENT);
    expect(doc.truncated).toBe(false);
    expect(doc.blocks).toHaveLength(5);
    expect(doc.blocks[0]).toEqual({
      kind: "heading",
      level: 1,
      text: "Title here",
      style: { bold: true, italic: true, color: "#123456" },
    });
    expect(doc.blocks[1]).toEqual({
      kind: "paragraph",
      text: "Plain <img src=x onerror=alert(1)> paragraph",
      style: {},
    });
    expect(doc.blocks[2]).toEqual({ kind: "list", ordered: true, items: ["First", "Second"] });
    expect(doc.blocks[3]).toEqual({ kind: "list", ordered: false, items: ["Bullet"] });
    expect(doc.blocks[4]).toEqual({ kind: "table", rows: [["A", "B"], ["C", "C"]] });
  });

  it("uses styles.xml for named styles and reads meta.xml title safely", () => {
    const stylesXml = `<?xml version="1.0"?>
<office:document-styles xmlns:office="${OFFICE}" xmlns:style="${STYLE}" xmlns:fo="${FO}">
  <office:styles>
    <style:style style:name="Meta" style:family="paragraph">
      <style:text-properties fo:color="#ABCDEF"/>
    </style:style>
  </office:styles>
</office:document-styles>`;
    const content = CONTENT.replace('text:style-name="Unsafe">Plain', 'text:style-name="Meta">Plain');
    const doc = parseOdt(content, stylesXml);
    expect(doc.blocks[1]).toEqual({
      kind: "paragraph",
      text: "Plain <img src=x onerror=alert(1)> paragraph",
      style: { color: "#abcdef" },
    });
    const meta = `<?xml version="1.0"?><office:document-meta xmlns:office="${OFFICE}" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:meta><dc:title>My Note</dc:title></office:meta></office:document-meta>`;
    expect(parseOdtTitle(meta)).toBe("My Note");
    expect(parseOdtTitle("<!DOCTYPE x [<!ENTITY a 'b'>]><x/>")).toBe("");
  });
});

describe("ODT security rejection", () => {
  it("rejects DOCTYPE / ENTITY declarations (XXE and entity expansion)", () => {
    const evil = `<!DOCTYPE office:document [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]>` + CONTENT;
    expect(() => parseOdt(evil)).toThrow(/unsafe/);
    expect(() => parseOdt('<?xml-stylesheet href="file:///etc/passwd"?>' + CONTENT)).toThrow(/unsafe/);
  });

  it("rejects non-ODF roots and malformed XML", () => {
    expect(() => parseOdt("<html><body>not odt</body></html>")).toThrow(/OpenDocument/);
    expect(() => parseOdt(`<office:document xmlns:office="${OFFICE}"><unclosed>`)).toThrow();
    expect(new OdtTooLargeError().name).toBe("OdtTooLargeError");
  });

  it("ignores annotation/script subtrees so no executable content leaks", () => {
    const xml = CONTENT.replace(
      "<text:p",
      '<office:annotation><text:p>hidden</text:p></office:annotation><text:p',
    );
    const doc = parseOdt(xml);
    expect(doc.blocks.some((b) => "text" in b && b.text.includes("hidden"))).toBe(false);
  });

  it("registers odt as a read-only structured preview, outside document indexing", () => {
    expect(formatPreviewer("docs/manual.odt")?.label).toBe("OpenDocument Text");
    expect(isIndexable("docs/manual.odt")).toBe(false);
  });
});
