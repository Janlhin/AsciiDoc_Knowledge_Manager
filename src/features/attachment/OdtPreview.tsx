import { type CSSProperties } from "react";
import { useApp } from "@app/AppContext";
import { useI18n } from "@core/i18n";
import { ODT_MAX_BYTES, OdtTooLargeError, parseOdt, parseOdtTitle, type OdtDocument, type OdtStyle } from "./odtParser";
import { useFormatResource } from "./useFormatResource";

/**
 * ODT (OpenDocument Text) read-only preview (issue #268).
 *
 * Unpacks `content.xml` / `styles.xml` / `meta.xml` with the existing `jszip`,
 * parses ODF namespaces via `DOMParser`, and renders React text nodes only —
 * `innerHTML` is never used and no blob URLs are created (so resource disposal
 * is simply dropping the parsed document through `useFormatResource`).
 * ODS / ODP and embedded images are non-goals.
 */
const EMPTY: OdtDocument = { blocks: [], truncated: false };

function styleToCss(style: OdtStyle): CSSProperties {
  return {
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? "italic" : undefined,
    color: style.color ?? undefined,
  };
}

export function OdtPreview({ path }: { path: string }) {
  const app = useApp();
  const t = useI18n();

  const { data, failed } = useFormatResource<OdtDocument & { title: string }>(path, async (isCancelled) => {
    const bytes = await app.vault.readBinary(path);
    if (isCancelled()) return { data: { ...EMPTY, title: "" } };
    if (bytes.byteLength > ODT_MAX_BYTES) throw new OdtTooLargeError();
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(bytes.slice());
    if (isCancelled()) return { data: { ...EMPTY, title: "" } };
    const contentEntry = zip.file("content.xml");
    if (!contentEntry) throw new Error("ODT archive has no content.xml");
    const contentXml = await contentEntry.async("string");
    if (isCancelled()) return { data: { ...EMPTY, title: "" } };
    const stylesEntry = zip.file("styles.xml");
    const stylesXml = stylesEntry ? await stylesEntry.async("string") : undefined;
    if (isCancelled()) return { data: { ...EMPTY, title: "" } };
    const metaEntry = zip.file("meta.xml");
    const title = metaEntry ? parseOdtTitle(await metaEntry.async("string")) : "";
    if (isCancelled()) return { data: { ...EMPTY, title: "" } };
    return { data: { ...parseOdt(contentXml, stylesXml), title } };
  });

  if (failed) {
    return (
      <div className="attachment-placeholder" data-testid="format-error">
        <span>{t("attachment.loadFailed")}</span>
      </div>
    );
  }
  if (data === null) {
    return (
      <div className="attachment-placeholder" data-testid="odt-loading">
        <span>{t("attachment.rendering")}</span>
      </div>
    );
  }
  if (data.blocks.length === 0) {
    return (
      <div className="attachment-placeholder" data-testid="odt-empty">
        <span>{t("attachment.odtEmpty")}</span>
      </div>
    );
  }

  return (
    <div className="format-odt markdown-rendered" data-testid="odt-preview">
      {data.title && <h1 className="format-odt-title">{data.title}</h1>}
      {data.truncated && (
        <p className="format-odt-notice" data-testid="odt-truncated">
          {t("attachment.odtTruncated")}
        </p>
      )}
      {data.blocks.map((block, index) => {
        if (block.kind === "heading") {
          const Tag = `h${block.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
          return <Tag key={index} style={styleToCss(block.style)}>{block.text}</Tag>;
        }
        if (block.kind === "paragraph") {
          return <p key={index} style={styleToCss(block.style)}>{block.text}</p>;
        }
        if (block.kind === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag key={index}>
              {block.items.map((item, i) => <li key={i}>{item}</li>)}
            </ListTag>
          );
        }
        return (
          <table key={index} className="format-odt-table">
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => <td key={c}>{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        );
      })}
    </div>
  );
}
