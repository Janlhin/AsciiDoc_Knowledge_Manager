/**
 * Shared Asciidoctor conversion attributes for the preview worker, the in-page
 * fallback and the export pipeline (issue #300).
 *
 * Verified against `node_modules/@asciidoctor/core@4.3.0` source:
 *  - `src/document.js:2060-2066` normalizes `icons`: any value other than
 *    "" / "font" becomes `attrs.icons = ""` + `attrs.icontype = <value>`.
 *  - `src/converter/html5.js:605-635` (`convert_admonition`) emits
 *    `<i class="fa icon-*" title="<caption>">` for `icons="font"`,
 *    `<img src="…/icons/note.text">` for `icons=""` or `icons="text"`, and
 *    `<div class="title">…</div>` ONLY when `icons` is ABSENT. Thus
 *    `icons: "text"` is a trap: it emits a broken icon image, not a label.
 *  - `src/parser.js:1083,1289` resolves `textlabel` from `<name>-caption`,
 *    with defaults in `src/constants.js:400-421` — including the `title`
 *    attribute on `<i class="fa icon-*">` under `icons="font"`.
 *
 * We use `icons: "font"` with localized `*-caption`, following the proven
 * pattern in `Koshlensky/asciidoc-live` (`styles.css:398-406`): display the
 * `title` caption via CSS `::after` (no Font Awesome font is shipped), while
 * keeping `icon:xxx[]` inline macros and callout markers on their native
 * `icons=font` rendering path.
 */

/** Caption locales resolved from the UI locale + browser language hint. */
export type AdocCaptionLocale = "en" | "zh" | "zh-Hant";

const ADMONITION_CAPTIONS: Record<AdocCaptionLocale, Record<string, string>> = {
  en: {
    "important-caption": "Important",
    "note-caption": "Note",
    "warning-caption": "Warning",
    "caution-caption": "Caution",
    "tip-caption": "Tip",
  },
  zh: {
    "important-caption": "重要",
    "note-caption": "备注",
    "warning-caption": "警告",
    "caution-caption": "注意",
    "tip-caption": "提示",
  },
  "zh-Hant": {
    "important-caption": "重要",
    "note-caption": "備註",
    "warning-caption": "警告",
    "caution-caption": "注意",
    "tip-caption": "提示",
  },
};

/** Narrow the app's UI locale (`Locale` incl. `zh-Hant`) to a caption locale. */
export function resolveAdocCaptionLocale(
  uiLocale: "en" | "zh" | "zh-Hant",
  navigatorLanguage?: string,
): AdocCaptionLocale {
  if (uiLocale === "zh-Hant") return "zh-Hant";
  if (uiLocale !== "zh") return "en";
  const lang = (
    navigatorLanguage ??
    (typeof navigator === "undefined" ? "" : (navigator.language ?? ""))
  ).toLowerCase();
  return /^zh[-_](?:hant|tw|hk|mo)\b/.test(lang) ? "zh-Hant" : "zh";
}

/**
 * Issue #477: render-only attributes a document header may declare when the
 * `adkm.asciidoctor.respectHeaderAttributes` setting is enabled.
 *
 * Deliberately a tight allowlist of attributes that only affect the produced
 * HTML fragment. Everything that can widen file access (`include-dir`,
 * `imagesdir`, `base_dir`, `stylesdir`, `docdir`, `includedir`, …), load
 * remote resources (`source-highlighter`, `stylesheet`, `linkcss`) or change
 * the output envelope (`showtitle`, `outfilesuffix`) is excluded: `safe:
 * "secure"` must stay the boundary even when a document opts in.
 */
export const ADOC_HEADER_ATTRIBUTE_NAMES = [
  "toc",
  "toclevels",
  "toc-title",
  "sectnums",
  "sectnumlevels",
  "sectanchors",
  "sectlinks",
  "icons",
  "stem",
] as const;

export type AdocHeaderAttributeName = (typeof ADOC_HEADER_ATTRIBUTE_NAMES)[number];

const ADOC_HEADER_ATTRIBUTE_SET: ReadonlySet<string> = new Set(ADOC_HEADER_ATTRIBUTE_NAMES);

/** Max length for free-text header values (`toc-title`) — keeps a hostile
 *  header from bloating the worker payload. */
const MAX_HEADER_TEXT_LENGTH = 200;

function stripWrappingQuotes(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).trim();
  }
  return value;
}

/**
 * Validate/normalize one header attribute value. Returns `undefined` when the
 * name is not whitelisted or the value is not one we can render safely; the
 * caller drops those entries (the built-in default stays in effect).
 */
export function sanitizeAdocHeaderAttribute(name: string, rawValue: string): string | undefined {
  const key = name.toLowerCase();
  if (!ADOC_HEADER_ATTRIBUTE_SET.has(key)) return undefined;
  const value = stripWrappingQuotes(rawValue.trim());
  switch (key) {
    case "toc": {
      const v = value.toLowerCase();
      return /^(?:|auto|left|right|preamble|macro)$/.test(v) ? v : undefined;
    }
    case "toclevels":
    case "sectnumlevels":
      return /^[1-5]$/.test(value) ? value : undefined;
    case "toc-title": {
      if (value === "" || value.length > MAX_HEADER_TEXT_LENGTH) return undefined;
      // Control characters (newlines, NULs, …) never belong in a caption.
      if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
      return value;
    }
    case "sectnums": {
      const v = value.toLowerCase();
      return /^(?:|all|none|sectnumlevels)$/.test(v) ? v : undefined;
    }
    case "sectanchors":
    case "sectlinks": {
      const v = value.toLowerCase();
      if (v === "" || v === "true") return "true";
      if (v === "false") return "false";
      return undefined;
    }
    case "icons":
      // `font` is the only mode that renders offline (CSS title captions).
      // Empty / `image` / `text` emit broken local icon <img> requests.
      return value.toLowerCase() === "font" ? "font" : undefined;
    case "stem":
      // KaTeX only consumes LaTeX math; asciimath (the empty default) stays
      // un-hydrated rather than being mis-rendered.
      return value.toLowerCase() === "latexmath" ? "latexmath" : undefined;
    default:
      return undefined;
  }
}

const HEADER_ATTR_ENTRY_RE = /^:([A-Za-z0-9_][A-Za-z0-9_-]*):[ \t]*(.*)$/;

/**
 * Issue #477: collect whitelisted render attributes declared in the document
 * header (the lines before the first blank line). Body-level `:attr:` entries
 * are intentionally ignored — only the document header may steer rendering.
 */
export function extractAdocHeaderAttributes(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = source.split(/\r?\n/);
  let inCommentBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (i === 0) line = line.replace(/^\uFEFF/, "");
    if (line.trim() === "") break; // header ends at the first blank line
    if (inCommentBlock) {
      if (/^\/{4,}\s*$/.test(line)) inCommentBlock = false;
      continue;
    }
    if (/^\/{4,}\s*$/.test(line)) {
      inCommentBlock = true;
      continue;
    }
    if (line.startsWith("//")) continue; // single-line header comment
    const match = HEADER_ATTR_ENTRY_RE.exec(line);
    if (!match) continue; // title / author / revision lines are not attributes
    const name = match[1].toLowerCase();
    if (!ADOC_HEADER_ATTRIBUTE_SET.has(name)) continue;
    const value = sanitizeAdocHeaderAttribute(name, match[2]);
    if (value !== undefined) result[name] = value;
  }
  return result;
}

export type AdocHeaderAttributes = Readonly<Record<string, string>>;

/**
 * Build the shared attribute set (icons=font + localized captions, CSS-rendered).
 * Issue #477: whitelisted document-header render attributes are merged on top
 * when supplied (callers gate this on `respectHeaderAttributes`, default OFF).
 * Values are re-validated here so no caller can smuggle in unsafe attributes.
 */
export function buildAdocAttributes(
  locale: AdocCaptionLocale = "en",
  headerAttributes: AdocHeaderAttributes = {},
): Record<string, string> {
  const base: Record<string, string> = {
    showtitle: "true",
    outfilesuffix: ".adoc",
    icons: "font",
    sectanchors: "false",
    ...ADMONITION_CAPTIONS[locale],
  };
  for (const [name, raw] of Object.entries(headerAttributes)) {
    const value = sanitizeAdocHeaderAttribute(name, String(raw));
    if (value !== undefined) base[name.toLowerCase()] = value;
  }
  return base;
}
