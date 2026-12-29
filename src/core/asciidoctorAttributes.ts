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

/** Build the shared attribute set (icons=font + localized captions, CSS-rendered). */
export function buildAdocAttributes(locale: AdocCaptionLocale = "en"): Record<string, string> {
  return {
    showtitle: "true",
    outfilesuffix: ".adoc",
    icons: "font",
    sectanchors: "false",
    ...ADMONITION_CAPTIONS[locale],
  };
}
