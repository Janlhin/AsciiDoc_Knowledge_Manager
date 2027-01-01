import type { I18nKey } from "@core/i18n";

/**
 * Structured offline syntax reference content (en/zh via i18n keys).
 * Pure data + pure helpers so tab selection and keyword filtering are unit-testable
 * without rendering the panel. No third-party dependency, no document writes.
 * Every RST / Djot example reflects only the syntax handled by the built-in parsers.
 */
export type SyntaxTab = "asciidoc" | "markdown" | "rst" | "djot" | "differences";

export interface SyntaxEntry {
  readonly id: string;
  readonly titleKey: I18nKey;
  readonly descKey: I18nKey;
  readonly syntax: string;
  /** Extra ASCII terms for keyword search across both locales. */
  readonly keywords: string;
}

/** Formats that can be compared side by side in the difference tab. */
export type DiffFormat = "asciidoc" | "markdown" | "rst" | "djot";

export const DIFF_FORMATS: readonly DiffFormat[] = ["asciidoc", "markdown", "rst", "djot"];

export const DIFF_FORMAT_LABEL_KEY: Record<DiffFormat, I18nKey> = {
  asciidoc: "syntaxGuide.diffColAsciiDoc",
  markdown: "syntaxGuide.diffColMarkdown",
  rst: "syntaxGuide.diffColRst",
  djot: "syntaxGuide.diffColDjot",
};

/** Default comparison pair: the only pair with the fullest row coverage. */
export const DEFAULT_DIFF_FORMATS: Readonly<{ left: DiffFormat; right: DiffFormat }> = {
  left: "asciidoc",
  right: "markdown",
};

export interface DifferenceRow {
  readonly id: string;
  readonly topicKey: I18nKey;
  /** Structured column formats — drive pair filtering and column labels. */
  readonly leftFormat: DiffFormat;
  readonly rightFormat: DiffFormat;
  readonly leftSyntax: string;
  readonly rightSyntax: string;
  readonly noteKey: I18nKey;
  readonly keywords: string;
}

export const SYNTAX_TABS: readonly SyntaxTab[] = [
  "asciidoc",
  "markdown",
  "rst",
  "djot",
  "differences",
];

export const ASCIIDOC_ENTRIES: readonly SyntaxEntry[] = [
  {
    id: "adoc-header",
    titleKey: "syntaxGuide.adoc.header",
    descKey: "syntaxGuide.adoc.headerDesc",
    syntax: "= Document Title\n:author: Jane Doe\n:toc: left\n:tags: adoc, notes",
    keywords: "header attributes metadata author toc",
  },
  {
    id: "adoc-headings",
    titleKey: "syntaxGuide.adoc.headings",
    descKey: "syntaxGuide.adoc.headingsDesc",
    syntax: "= Title\n== Section\n=== Subsection\n==== Sub-subsection",
    keywords: "heading level title equals",
  },
  {
    id: "adoc-paragraphs",
    titleKey: "syntaxGuide.adoc.paragraphs",
    descKey: "syntaxGuide.adoc.paragraphsDesc",
    syntax: "First line +\nSecond line\n\nNew paragraph",
    keywords: "paragraph line break plus hard",
  },
  {
    id: "adoc-lists",
    titleKey: "syntaxGuide.adoc.lists",
    descKey: "syntaxGuide.adoc.listsDesc",
    syntax: "* item\n** nested item\n. step one\n. step two\nterm:: definition",
    keywords: "list unordered ordered nested description",
  },
  {
    id: "adoc-delimited",
    titleKey: "syntaxGuide.adoc.delimited",
    descKey: "syntaxGuide.adoc.delimitedDesc",
    syntax: "----\nliteral or code\n----\n\n====\nsidebar\n====\n\n****\nquoted excerpt\n****",
    keywords: "delimited block literal sidebar quote",
  },
  {
    id: "adoc-xref",
    titleKey: "syntaxGuide.adoc.xref",
    descKey: "syntaxGuide.adoc.xrefDesc",
    syntax: "<<section-id>>\nxref:guide.adoc[Guide]\nxref:guide.adoc#intro[Intro]",
    keywords: "xref cross reference anchor link",
  },
  {
    id: "adoc-include",
    titleKey: "syntaxGuide.adoc.include",
    descKey: "syntaxGuide.adoc.includeDesc",
    syntax: "include::partials/intro.adoc[]\ninclude::partials/common.adoc[lines=1..10]",
    keywords: "include partial reuse compose",
  },
  {
    id: "adoc-footnote",
    titleKey: "syntaxGuide.adoc.footnote",
    descKey: "syntaxGuide.adoc.footnoteDesc",
    syntax: "A claim.footnote:[Source: docs/format-contract.adoc]",
    keywords: "footnote inline source",
  },
  {
    id: "adoc-table",
    titleKey: "syntaxGuide.adoc.table",
    descKey: "syntaxGuide.adoc.tableDesc",
    syntax: '[cols="2,2", options="header"]\n|===\n| Format | Extension\n| AsciiDoc | .adoc\n|===',
    keywords: "table columns pipe header",
  },
  {
    id: "adoc-image",
    titleKey: "syntaxGuide.adoc.image",
    descKey: "syntaxGuide.adoc.imageDesc",
    syntax: ".Architecture diagram\n[#fig-arch]\nimage::assets/arch.png[Architecture, 600]",
    keywords: "image block attribute caption id figure",
  },
  {
    id: "adoc-admonition",
    titleKey: "syntaxGuide.adoc.admonition",
    descKey: "syntaxGuide.adoc.admonitionDesc",
    syntax: "NOTE: Use xref: for .adoc notes.\n\n[TIP]\n====\nKeep block attributes above the delimiter.\n====",
    keywords: "admonition note tip warning important caution",
  },
];

export const MARKDOWN_ENTRIES: readonly SyntaxEntry[] = [
  {
    id: "md-headings",
    titleKey: "syntaxGuide.md.headings",
    descKey: "syntaxGuide.md.headingsDesc",
    syntax: "# Title\n## Section\n### Subsection\n\nSetext Title\n============",
    keywords: "heading atx setext hash title",
  },
  {
    id: "md-emphasis",
    titleKey: "syntaxGuide.md.emphasis",
    descKey: "syntaxGuide.md.emphasisDesc",
    syntax: "*bold* _italic_ **strong** ~~strike~~ `code`",
    keywords: "emphasis bold italic strong inline code",
  },
  {
    id: "md-links-images",
    titleKey: "syntaxGuide.md.linksImages",
    descKey: "syntaxGuide.md.linksImagesDesc",
    syntax: "[label](https://example.com)\n![alt](assets/pic.png)",
    keywords: "link url image alt href",
  },
  {
    id: "md-tasks",
    titleKey: "syntaxGuide.md.tasks",
    descKey: "syntaxGuide.md.tasksDesc",
    syntax: "- [x] done\n- [ ] todo",
    keywords: "task checkbox gfm todo done",
  },
  {
    id: "md-table",
    titleKey: "syntaxGuide.md.table",
    descKey: "syntaxGuide.md.tableDesc",
    syntax: "| Format | Extension |\n| --- | --- |\n| Markdown | .md |",
    keywords: "table gfm pipe align",
  },
  {
    id: "md-strike",
    titleKey: "syntaxGuide.md.strike",
    descKey: "syntaxGuide.md.strikeDesc",
    syntax: "~~removed text~~",
    keywords: "strikethrough strike delete gfm",
  },
  {
    id: "md-footnote",
    titleKey: "syntaxGuide.md.footnote",
    descKey: "syntaxGuide.md.footnoteDesc",
    syntax: "A claim[^1].\n\n[^1]: Source details.",
    keywords: "footnote gfm reference",
  },
  {
    id: "md-wikilink",
    titleKey: "syntaxGuide.md.wikilink",
    descKey: "syntaxGuide.md.wikilinkDesc",
    syntax: "[[Note Title]]\n[[Note Title#Section]]\n![[Image.png]]",
    keywords: "wikilink embed adkm double bracket",
  },
  {
    id: "md-frontmatter",
    titleKey: "syntaxGuide.md.frontmatter",
    descKey: "syntaxGuide.md.frontmatterDesc",
    syntax: "---\ntitle: My Note\ntags: [notes, guide]\n---",
    keywords: "frontmatter yaml metadata tags",
  },
  {
    id: "md-fenced",
    titleKey: "syntaxGuide.md.fenced",
    descKey: "syntaxGuide.md.fencedDesc",
    syntax: "```ts\nconst answer = 42;\n```",
    keywords: "fenced code block lang backticks",
  },
];

/** reStructuredText examples limited to the supported minimal subset. */
export const RST_ENTRIES: readonly SyntaxEntry[] = [
  {
    id: "rst-headings",
    titleKey: "syntaxGuide.rst.headings",
    descKey: "syntaxGuide.rst.headingsDesc",
    syntax: "===============\nDocument Title\n===============\n\nSection\n--------\n\nSubsection\n^^^^^^^^^^",
    keywords: "rst heading title adornment underline overline",
  },
  {
    id: "rst-emphasis",
    titleKey: "syntaxGuide.rst.emphasis",
    descKey: "syntaxGuide.rst.emphasisDesc",
    syntax: "**strong** and *emphasis*\n\n``inline literal`` and `code`:code\n\n`label`:emphasis",
    keywords: "rst strong emphasis literal inline role",
  },
  {
    id: "rst-links",
    titleKey: "syntaxGuide.rst.links",
    descKey: "syntaxGuide.rst.linksDesc",
    syntax: "`Guide <guide.adoc>`_ and `Home`_\n\n.. _Home: index.rst\n.. _appendix:\n.. __: https://example.com",
    keywords: "rst link target anchor named anonymous hyperlink",
  },
  {
    id: "rst-code",
    titleKey: "syntaxGuide.rst.code",
    descKey: "syntaxGuide.rst.codeDesc",
    syntax: ".. code-block:: ts\n\n   const answer = 42;\n\n.. sourcecode:: js\n\n   console.log(answer);",
    keywords: "rst directive code block sourcecode language",
  },
  {
    id: "rst-literal",
    titleKey: "syntaxGuide.rst.literal",
    descKey: "syntaxGuide.rst.literalDesc",
    syntax: "Example::\n\n   indented literal text\n   stays verbatim\n",
    keywords: "rst literal block double colon indentation",
  },
  {
    id: "rst-directives",
    titleKey: "syntaxGuide.rst.directives",
    descKey: "syntaxGuide.rst.directivesDesc",
    syntax: ".. note:: Callout title\n\n   Body text with *emphasis*.\n\n.. include:: partials/intro.rst",
    keywords: "rst directive note include comment block",
  },
  {
    id: "rst-footnotes",
    titleKey: "syntaxGuide.rst.footnotes",
    descKey: "syntaxGuide.rst.footnotesDesc",
    syntax: "A claim [1]_.\n\n.. [1] Source details.",
    keywords: "rst footnote reference definition",
  },
];

/** Djot examples limited to the supported minimal subset. */
export const DJOT_ENTRIES: readonly SyntaxEntry[] = [
  {
    id: "djot-headings",
    titleKey: "syntaxGuide.djot.headings",
    descKey: "syntaxGuide.djot.headingsDesc",
    syntax: "= Title\n\n== Section\n\n=== Subsection",
    keywords: "djot heading title equals level",
  },
  {
    id: "djot-emphasis",
    titleKey: "syntaxGuide.djot.emphasis",
    descKey: "syntaxGuide.djot.emphasisDesc",
    syntax: "*strong* and _emphasis_\n\n`inline code`",
    keywords: "djot strong emphasis inline code",
  },
  {
    id: "djot-links",
    titleKey: "syntaxGuide.djot.links",
    descKey: "syntaxGuide.djot.linksDesc",
    syntax: "[Guide](guide.djot)\n[Guide][ref]\n![Alt](assets/pic.png)\n<https://example.com>\n\n[ref]: guide.djot",
    keywords: "djot link reference image autolink url",
  },
  {
    id: "djot-attributes",
    titleKey: "syntaxGuide.djot.attributes",
    descKey: "syntaxGuide.djot.attributesDesc",
    syntax: ":id=intro\n= Heading {#custom .lead}\n\n{#block-id .note}\nParagraph",
    keywords: "djot attribute id class lang block",
  },
  {
    id: "djot-code",
    titleKey: "syntaxGuide.djot.code",
    descKey: "syntaxGuide.djot.codeDesc",
    syntax: "```ts\nconst answer = 42;\n```\n\n:lang=js\n~~~\nconsole.log(answer);\n~~~",
    keywords: "djot fenced code block lang backtick tilde",
  },
  {
    id: "djot-blocks",
    titleKey: "syntaxGuide.djot.blocks",
    descKey: "syntaxGuide.djot.blocksDesc",
    syntax: "> Quoted passage\n\n- bullet one\n- bullet two\n\n1. first step\n2. second step",
    keywords: "djot blockquote list bullet ordered",
  },
  {
    id: "djot-footnotes",
    titleKey: "syntaxGuide.djot.footnotes",
    descKey: "syntaxGuide.djot.footnotesDesc",
    syntax: "A claim[^1].\n\n[^1]: Source details.",
    keywords: "djot footnote reference definition",
  },
];

export const DIFFERENCE_ROWS: readonly DifferenceRow[] = [
  {
    id: "diff-heading",
    topicKey: "syntaxGuide.diff.heading",
    leftFormat: "asciidoc",
    rightFormat: "markdown",
    leftSyntax: "= Document Title\n== Section",
    rightSyntax: "# Document Title\n## Section",
    noteKey: "syntaxGuide.diff.headingNote",
    keywords: "heading title equals hash = #",
  },
  {
    id: "diff-link",
    topicKey: "syntaxGuide.diff.link",
    leftFormat: "asciidoc",
    rightFormat: "markdown",
    leftSyntax: "<<section-id>>\nxref:guide.adoc[Guide]",
    rightSyntax: "[Guide](guide.md)\n[[Note Title]]",
    noteKey: "syntaxGuide.diff.linkNote",
    keywords: "xref wikilink link anchor reference url",
  },
  {
    id: "diff-break",
    topicKey: "syntaxGuide.diff.break",
    leftFormat: "asciidoc",
    rightFormat: "markdown",
    leftSyntax: "First line +\nSecond line",
    rightSyntax: "First line  \nSecond line\n\nor: First line<br>Second line",
    noteKey: "syntaxGuide.diff.breakNote",
    keywords: "line break plus hard soft br",
  },
  {
    id: "diff-metadata",
    topicKey: "syntaxGuide.diff.metadata",
    leftFormat: "asciidoc",
    rightFormat: "markdown",
    leftSyntax: "= Title\n:author: Jane Doe",
    rightSyntax: "---\ntitle: Title\nauthor: Jane Doe\n---",
    noteKey: "syntaxGuide.diff.metadataNote",
    keywords: "frontmatter yaml header attributes metadata",
  },
  {
    id: "diff-include",
    topicKey: "syntaxGuide.diff.include",
    leftFormat: "asciidoc",
    rightFormat: "markdown",
    leftSyntax: "include::partials/intro.adoc[]",
    rightSyntax: "(no native equivalent)",
    noteKey: "syntaxGuide.diff.includeNote",
    keywords: "include partial reuse",
  },
  {
    id: "diff-code",
    topicKey: "syntaxGuide.diff.code",
    leftFormat: "asciidoc",
    rightFormat: "markdown",
    leftSyntax: "[source,ts]\n----\nconst x = 1;\n----",
    rightSyntax: "```ts\nconst x = 1;\n```",
    noteKey: "syntaxGuide.diff.codeNote",
    keywords: "source code fence delimited block language",
  },
  {
    id: "diff-rst-heading",
    topicKey: "syntaxGuide.diff.rst.heading",
    leftFormat: "asciidoc",
    rightFormat: "rst",
    leftSyntax: "= Document Title\n== Section",
    rightSyntax: "===============\nDocument Title\n===============\n\nSection\n--------",
    noteKey: "syntaxGuide.diff.rst.headingNote",
    keywords: "rst heading adornment underline overline =",
  },
  {
    id: "diff-rst-link",
    topicKey: "syntaxGuide.diff.rst.link",
    leftFormat: "asciidoc",
    rightFormat: "rst",
    leftSyntax: "<<section-id>>\nxref:guide.adoc[Guide]",
    rightSyntax: "`Guide <guide.adoc>`_\n.. _section-id:",
    noteKey: "syntaxGuide.diff.rst.linkNote",
    keywords: "rst target anchor hyperlink xref link",
  },
  {
    id: "diff-rst-code",
    topicKey: "syntaxGuide.diff.rst.code",
    leftFormat: "asciidoc",
    rightFormat: "rst",
    leftSyntax: "[source,ts]\n----\nconst x = 1;\n----",
    rightSyntax: ".. code-block:: ts\n\n   const x = 1;",
    noteKey: "syntaxGuide.diff.rst.codeNote",
    keywords: "rst code-block directive indented language",
  },
  {
    id: "diff-djot-heading",
    topicKey: "syntaxGuide.diff.djot.heading",
    leftFormat: "asciidoc",
    rightFormat: "djot",
    leftSyntax: "= Document Title\n== Section",
    rightSyntax: "= Document Title\n\n== Section",
    noteKey: "syntaxGuide.diff.djot.headingNote",
    keywords: "djot heading equals blank line level",
  },
  {
    id: "diff-djot-attr",
    topicKey: "syntaxGuide.diff.djot.attr",
    leftFormat: "asciidoc",
    rightFormat: "djot",
    leftSyntax: ":author: Jane Doe\n[#intro]",
    rightSyntax: ":id=intro\n:class=lead\n\n{#intro .lead}\nParagraph",
    noteKey: "syntaxGuide.diff.djot.attrNote",
    keywords: "djot attribute id class lang block",
  },
  {
    id: "diff-djot-link",
    topicKey: "syntaxGuide.diff.djot.link",
    leftFormat: "asciidoc",
    rightFormat: "djot",
    leftSyntax: "xref:guide.adoc[Guide]",
    rightSyntax: "[Guide](guide.djot)\n[Guide][ref]\n\n[ref]: guide.djot",
    noteKey: "syntaxGuide.diff.djot.linkNote",
    keywords: "djot link reference definition url",
  },
];

/**
 * Rows that compare formats `a` and `b`. Stored rows are oriented with AsciiDoc
 * on the left; when the user picks the reverse order the row is mirrored so
 * column A always renders the first selected format.
 */
export function diffRowsForPair(a: DiffFormat, b: DiffFormat): DifferenceRow[] {
  const rows: DifferenceRow[] = [];
  for (const row of DIFFERENCE_ROWS) {
    if (row.leftFormat === a && row.rightFormat === b) {
      rows.push(row);
    } else if (row.leftFormat === b && row.rightFormat === a) {
      rows.push({
        ...row,
        leftFormat: row.rightFormat,
        rightFormat: row.leftFormat,
        leftSyntax: row.rightSyntax,
        rightSyntax: row.leftSyntax,
      });
    }
  }
  return rows;
}

/** Resolve the default tab from the active file extension (AsciiDoc-first). */
export function defaultSyntaxTab(filePath: string | null): SyntaxTab {
  if (filePath === null) return "asciidoc";
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : "";
  if (ext === "md" || ext === "markdown" || ext === "mdown") return "markdown";
  if (ext === "rst") return "rst";
  if (ext === "djot") return "djot";
  return "asciidoc";
}

function includesFolded(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle);
}

/** Case-insensitive keyword filter across localized text, snippet and ASCII keywords. */
export function matchesSyntaxQuery(
  entry: SyntaxEntry,
  query: string,
  translate: (key: I18nKey) => string,
): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return (
    includesFolded(translate(entry.titleKey), q) ||
    includesFolded(translate(entry.descKey), q) ||
    includesFolded(entry.syntax, q) ||
    includesFolded(entry.keywords, q)
  );
}

/** Case-insensitive keyword filter for the difference table. */
export function matchesDifferenceQuery(
  row: DifferenceRow,
  query: string,
  translate: (key: I18nKey) => string,
): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return (
    includesFolded(translate(row.topicKey), q) ||
    includesFolded(translate(DIFF_FORMAT_LABEL_KEY[row.leftFormat]), q) ||
    includesFolded(translate(DIFF_FORMAT_LABEL_KEY[row.rightFormat]), q) ||
    includesFolded(translate(row.noteKey), q) ||
    includesFolded(row.leftSyntax, q) ||
    includesFolded(row.rightSyntax, q) ||
    includesFolded(row.keywords, q)
  );
}

export function entriesForTab(tab: SyntaxTab): readonly SyntaxEntry[] {
  switch (tab) {
    case "markdown":
      return MARKDOWN_ENTRIES;
    case "rst":
      return RST_ENTRIES;
    case "djot":
      return DJOT_ENTRIES;
    default:
      return ASCIIDOC_ENTRIES;
  }
}
