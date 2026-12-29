import type { I18nKey } from "@core/i18n";

/**
 * Issue #265 — structured offline syntax reference content (en/zh via i18n keys).
 * Pure data + pure helpers so tab selection and keyword filtering are unit-testable
 * without rendering the panel. No third-party dependency, no document writes.
 */
export type SyntaxTab = "asciidoc" | "markdown" | "differences";

export interface SyntaxEntry {
  readonly id: string;
  readonly titleKey: I18nKey;
  readonly descKey: I18nKey;
  readonly syntax: string;
  /** Extra ASCII terms for keyword search across both locales. */
  readonly keywords: string;
}

export interface DifferenceRow {
  readonly id: string;
  readonly topicKey: I18nKey;
  readonly adocSyntax: string;
  readonly mdSyntax: string;
  readonly noteKey: I18nKey;
  readonly keywords: string;
}

export const SYNTAX_TABS: readonly SyntaxTab[] = ["asciidoc", "markdown", "differences"];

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

export const DIFFERENCE_ROWS: readonly DifferenceRow[] = [
  {
    id: "diff-heading",
    topicKey: "syntaxGuide.diff.heading",
    adocSyntax: "= Document Title\n== Section",
    mdSyntax: "# Document Title\n## Section",
    noteKey: "syntaxGuide.diff.headingNote",
    keywords: "heading title equals hash = #",
  },
  {
    id: "diff-link",
    topicKey: "syntaxGuide.diff.link",
    adocSyntax: "<<section-id>>\nxref:guide.adoc[Guide]",
    mdSyntax: "[Guide](guide.md)\n[[Note Title]]",
    noteKey: "syntaxGuide.diff.linkNote",
    keywords: "xref wikilink link anchor reference url",
  },
  {
    id: "diff-break",
    topicKey: "syntaxGuide.diff.break",
    adocSyntax: "First line +\nSecond line",
    mdSyntax: "First line  \nSecond line\n\nor: First line<br>Second line",
    noteKey: "syntaxGuide.diff.breakNote",
    keywords: "line break plus hard soft br",
  },
  {
    id: "diff-metadata",
    topicKey: "syntaxGuide.diff.metadata",
    adocSyntax: "= Title\n:author: Jane Doe",
    mdSyntax: "---\ntitle: Title\nauthor: Jane Doe\n---",
    noteKey: "syntaxGuide.diff.metadataNote",
    keywords: "frontmatter yaml header attributes metadata",
  },
  {
    id: "diff-include",
    topicKey: "syntaxGuide.diff.include",
    adocSyntax: "include::partials/intro.adoc[]",
    mdSyntax: "(no native equivalent)",
    noteKey: "syntaxGuide.diff.includeNote",
    keywords: "include partial reuse",
  },
  {
    id: "diff-code",
    topicKey: "syntaxGuide.diff.code",
    adocSyntax: "[source,ts]\n----\nconst x = 1;\n----",
    mdSyntax: "```ts\nconst x = 1;\n```",
    noteKey: "syntaxGuide.diff.codeNote",
    keywords: "source code fence delimited block language",
  },
];

/** Resolve the default tab from the active file extension (AsciiDoc-first, #264). */
export function defaultSyntaxTab(filePath: string | null): SyntaxTab {
  if (filePath === null) return "asciidoc";
  const dot = filePath.lastIndexOf(".");
  const ext = dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : "";
  return ext === "md" || ext === "markdown" || ext === "mdown" ? "markdown" : "asciidoc";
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
    includesFolded(translate(row.noteKey), q) ||
    includesFolded(row.adocSyntax, q) ||
    includesFolded(row.mdSyntax, q) ||
    includesFolded(row.keywords, q)
  );
}

export function entriesForTab(tab: SyntaxTab): readonly SyntaxEntry[] {
  return tab === "asciidoc" ? ASCIIDOC_ENTRIES : MARKDOWN_ENTRIES;
}
