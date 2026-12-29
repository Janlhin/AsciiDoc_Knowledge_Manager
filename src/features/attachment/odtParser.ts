/**
 * Read-only ODT (OpenDocument Text) parser (issue #268).
 *
 * `content.xml` (and optionally `styles.xml`) is parsed with the platform
 * `DOMParser` in XML mode using ODF namespace checks. Output is a plain block
 * model rendered by React text nodes — never `innerHTML`. DOCTYPE / ENTITY
 * declarations are rejected up-front (XXE / entity expansion), and the small
 * style subset is whitelisted (bold / italic / `#RRGGBB` only).
 *
 * Embedded images, headers/footers, and complex layout are intentionally
 * ignored (non-goals for #268).
 */
const NS = {
  office: "urn:oasis:names:tc:opendocument:xmlns:office:1.0",
  style: "urn:oasis:names:tc:opendocument:xmlns:style:1.0",
  text: "urn:oasis:names:tc:opendocument:xmlns:text:1.0",
  table: "urn:oasis:names:tc:opendocument:xmlns:table:1.0",
  fo: "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0",
  dc: "http://purl.org/dc/elements/1.1/",
} as const;

export const ODT_MAX_BYTES = 5 * 1024 * 1024;
export const ODT_MAX_BLOCKS = 5_000;
const MAX_XML_CHARS = 8_000_000;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 32;
const MAX_REPEAT = 32;
const MAX_DEPTH = 16;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

const UNSAFE_XML = /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i;

export class OdtTooLargeError extends Error {
  constructor() {
    super(`odt exceeds ${ODT_MAX_BYTES} bytes`);
    this.name = "OdtTooLargeError";
  }
}

export interface OdtStyle {
  bold?: boolean;
  italic?: boolean;
  color?: string;
}

export type OdtBlock =
  | { kind: "heading"; level: number; text: string; style: OdtStyle }
  | { kind: "paragraph"; text: string; style: OdtStyle }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "table"; rows: string[][] };

export interface OdtDocument {
  blocks: OdtBlock[];
  truncated: boolean;
}

function parseXml(xml: string, expectedRoot = "document"): Document {
  if (xml.length > MAX_XML_CHARS || UNSAFE_XML.test(xml)) {
    throw new Error("unsafe or oversized ODF XML");
  }
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new Error("malformed ODF XML");
  }
  const root = doc.documentElement;
  if (
    root === null ||
    root.localName !== expectedRoot ||
    root.namespaceURI !== NS.office
  ) {
    throw new Error("not an OpenDocument XML file");
  }
  return doc;
}

/** Collect whitelisted text styles keyed by `style:name` across both XML parts. */
function collectStyles(
  parts: { xml: string; root: string }[],
): { styles: Map<string, OdtStyle>; orderedLists: Set<string> } {
  const styles = new Map<string, OdtStyle>();
  const orderedLists = new Set<string>();
  for (const { xml, root: expectedRoot } of parts) {
    const doc = parseXml(xml, expectedRoot);
    const elements = [
      ...Array.from(doc.getElementsByTagNameNS(NS.style, "style")),
      ...Array.from(doc.getElementsByTagNameNS(NS.text, "list-style")),
    ];
    for (const el of Array.from(elements)) {
      const family = el.getAttributeNS(NS.style, "family");
      const name = el.getAttributeNS(NS.style, "name");
      if (!name) continue;
      // <text:list-style style:name="..."> has no style:family attribute in ODF.
      if ((el.namespaceURI === NS.text && el.localName === "list-style") || family === "list-style") {
        const levels = Array.from(el.children).filter(
          (child) => child.localName === "list-level-style-number",
        );
        if (levels.length > 0) orderedLists.add(name);
        continue;
      }
      if (family !== "text" && family !== "paragraph") continue;
      const props = Array.from(el.children).find((child) => child.localName === "text-properties");
      if (!props) continue;
      const style: OdtStyle = {};
      const weight = props.getAttributeNS(NS.fo, "font-weight");
      if (weight === "bold" || weight === "700") style.bold = true;
      const fontStyle = props.getAttributeNS(NS.fo, "font-style");
      if (fontStyle === "italic" || fontStyle === "oblique") style.italic = true;
      const color = props.getAttributeNS(NS.fo, "color")?.trim() ?? "";
      if (HEX_COLOR.test(color)) style.color = color.toLowerCase();
      if (Object.keys(style).length > 0) styles.set(name, style);
    }
  }
  return { styles, orderedLists };
}

/** Extract plain text while skipping annotation / script subtrees. */
function safeTextOf(el: Element, depth = 0): string {
  if (depth > MAX_DEPTH) return "";
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      out += child.nodeValue ?? "";
    } else if (child.nodeType === 1) {
      const element = child as Element;
      const local = element.localName.toLowerCase();
      if (local === "annotation" || local === "annotation-end" || local === "script") continue;
      out += safeTextOf(element, depth + 1);
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

function repeatCount(el: Element, attr: string): number {
  const raw = el.getAttributeNS(NS.table, attr);
  const n = raw === null ? 1 : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_REPEAT) : 1;
}

/** Parse an ODT `content.xml` (+ optional `styles.xml`) into renderable blocks. */
export function parseOdt(contentXml: string, stylesXml?: string): OdtDocument {
  const content = parseXml(contentXml);
  // styles.xml first so content.xml's automatic styles take precedence.
  const parts = stylesXml
    ? [{ xml: stylesXml, root: "document-styles" }, { xml: contentXml, root: "document" }]
    : [{ xml: contentXml, root: "document" }];
  const { styles, orderedLists } = collectStyles(parts);

  const body = Array.from(content.getElementsByTagNameNS(NS.office, "body"))[0];
  const textRoot = body === undefined
    ? undefined
    : Array.from(body.children).find((el) => el.localName === "text" && el.namespaceURI === NS.office);
  if (!textRoot) throw new Error("ODT document has no office:text body");

  const blocks: OdtBlock[] = [];
  let truncated = false;
  const add = (block: OdtBlock): void => {
    if (blocks.length >= ODT_MAX_BLOCKS) {
      truncated = true;
      return;
    }
    blocks.push(block);
  };

  const styleFor = (el: Element): OdtStyle => {
    const name = el.getAttributeNS(NS.text, "style-name");
    return name ? styles.get(name) ?? {} : {};
  };

  const walk = (parent: Element, depth = 0): void => {
    if (depth > MAX_DEPTH) {
      truncated = true;
      return;
    }
    for (const child of Array.from(parent.children)) {
      if (blocks.length >= ODT_MAX_BLOCKS) {
        truncated = true;
        return;
      }
      const { namespaceURI, localName } = child;
      if (namespaceURI === NS.text) {
        if (localName === "h") {
          const levelRaw = Number(child.getAttributeNS(NS.text, "outline-level") || "1");
          const level = Number.isFinite(levelRaw) ? Math.min(6, Math.max(1, Math.floor(levelRaw))) : 1;
          const text = safeTextOf(child);
          if (text) add({ kind: "heading", level, text, style: styleFor(child) });
        } else if (localName === "p") {
          const text = safeTextOf(child);
          if (text) add({ kind: "paragraph", text, style: styleFor(child) });
        } else if (localName === "list") {
          const items: string[] = [];
          for (const item of Array.from(child.children)) {
            if (item.namespaceURI !== NS.text || item.localName !== "list-item") continue;
            const paragraph = Array.from(item.children).find(
              (c) => c.namespaceURI === NS.text && (c.localName === "p" || c.localName === "h"),
            );
            const text = paragraph ? safeTextOf(paragraph) : "";
            if (text) items.push(text);
          }
          if (items.length > 0) {
            const name = child.getAttributeNS(NS.text, "style-name") ?? "";
            add({ kind: "list", ordered: orderedLists.has(name), items });
          }
        } else if (localName === "list-item" || localName === "span" || localName === "a") {
          walk(child, depth + 1);
        }
        // text:sequence-decls, text:tracked-changes, etc. are ignored.
      } else if (namespaceURI === NS.table && localName === "table") {
        const rows: string[][] = [];
        for (const rowEl of Array.from(child.children)) {
          if (rowEl.namespaceURI !== NS.table || rowEl.localName !== "table-row") continue;
          const rowRepeat = repeatCount(rowEl, "number-rows-repeated");
          const cells: string[] = [];
          for (const cellEl of Array.from(rowEl.children)) {
            if (
              cellEl.namespaceURI !== NS.table ||
              (cellEl.localName !== "table-cell" && cellEl.localName !== "covered-table-cell")
            ) {
              continue;
            }
            const paragraphs = Array.from(cellEl.children).filter(
              (c) => c.namespaceURI === NS.text && c.localName === "p",
            );
            const value = paragraphs.map(safeTextOf).filter((s) => s !== "").join("\n");
            const colRepeat = Math.min(repeatCount(cellEl, "number-columns-repeated"), MAX_TABLE_COLS - cells.length);
            for (let r = 0; r < colRepeat; r++) cells.push(value);
            if (cells.length >= MAX_TABLE_COLS) {
              truncated = true;
              break;
            }
          }
          for (let r = 0; r < rowRepeat && rows.length < MAX_TABLE_ROWS; r++) {
            rows.push([...cells]);
          }
          if (rows.length >= MAX_TABLE_ROWS) {
            truncated = true;
            break;
          }
        }
        if (rows.length > 0) add({ kind: "table", rows });
      }
      // draw:* (embedded images), office:annotation, etc. are ignored.
    }
  };

  walk(textRoot);
  return { blocks, truncated };
}

/** Best-effort document title from `meta.xml` `<dc:title>` (optional part). */
export function parseOdtTitle(metaXml: string): string {
  if (metaXml.length > MAX_XML_CHARS || UNSAFE_XML.test(metaXml)) return "";
  try {
    const doc = new DOMParser().parseFromString(metaXml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return "";
    const title = Array.from(doc.getElementsByTagNameNS(NS.dc, "title"))[0];
    return title ? (title.textContent ?? "").trim().slice(0, 300) : "";
  } catch {
    return "";
  }
}
