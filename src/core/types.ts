/**
 * Geode core types — the shared contract between all feature modules.
 * Paths are always vault-relative with forward slashes, e.g. "Notes/Welcome.md".
 */

export interface FileNode {
  kind: "file";
  /** vault-relative path, forward slashes */
  path: string;
  /** file name with extension */
  name: string;
  /** name without extension */
  basename: string;
  extension: string;
  /** R265 — TFile.stat: created time, ms epoch (desktop FS / memory session). Optional:
   *  carried by the listing when available; compat TFile.stat falls back when absent. */
  ctime?: number;
  /** R265 — last-modified time, ms epoch. */
  mtime?: number;
  /** R265 — size in bytes. */
  size?: number;
}

export interface FolderNode {
  kind: "folder";
  /** vault-relative path; "" for vault root */
  path: string;
  name: string;
  children: Array<FileNode | FolderNode>;
}

export type VaultNode = FileNode | FolderNode;

/** T-070 reference verdict.
 *  - `resolved`       — resolved to a file that exists in the index;
 *  - `broken`         — path resolved but the target file is missing from the index;
 *  - `anchor-missing` — the target file exists, but its referenced anchor/heading
 *                        is not found on a complete, exact model (A5 gate; the
 *                        graph edge still follows the resolved file path);
 *  - `unresolved`     — grammar-level undecidable (undefined attribute, dynamic/non-path
 *                       target, rejected/out-of-jail include path, conditional-block eval
 *                       failure), or the target model is incomplete so the anchor cannot
 *                       be judged (`incomplete-target`). */
export type LinkRefStatus = "resolved" | "broken" | "anchor-missing" | "unresolved";

/** A wikilink or markdown link found inside a note. */
export interface LinkRef {
  /** raw link target as written. wikilink: "Welcome" / "Notes/Welcome";
   *  markdown: the raw href as written, e.g. "note.md" / "folder/note.md#sec"
   *  (URL-encoded, with anchor — `resolveMarkdownLink` decodes/strips). */
  target: string;
  /** display alias if given via [[target|alias]], or the markdown link text. */
  alias?: string;
  /** character offset of the link in the file */
  from: number;
  to: number;
  /** surrounding-line snippet captured at parse time (for backlink context) */
  context?: string;
  /** R70: `[[wikilink]]` vs `[text](markdown.md)` — drives the rewrite engine's
   *  per-kind splice/reconstruction branch. */
  kind: "wikilink" | "markdown";
  /** Raw anchor/subpath text after the `#` (before any `|` alias), when the link
   *  carries one. Additive; resolution still strips it from `target`. */
  subpath?: string;
  /** ADKM: the AsciiDoc macro that produced this link, when the source is
   *  AsciiDoc. Deliberately NOT folded into `kind` — that field is compared
   *  with `===` in `linkRewrite.ts`, `linkAtCursor.ts` and the Obsidian compat
   *  layer, so adding members would silently send those branches to `else`
   *  (renaming a file would stop rewriting adoc xrefs). Additive only. */
  syntax?: "xref" | "xref-short" | "link-macro" | "include";
  /** A4: preserved macro attributes for an `include::` (tag/tags/lines/
   *  leveloffset/...). Additive and optional; other syntaxes leave it unset. */
  macroAttrs?: Record<string, string>;
  /** T-070: three-state verdict against the index (charter §5.1). Filled by the
   *  resolution/report pass; parsers never guess it. Optional for backward
   *  compatibility with hydrated metadata written before T-070. */
  status?: LinkRefStatus;
  /** T-070: 1-based source line, recorded at parse time (never reverse-searched
   *  from the string later, which misaligns on repeated lines). */
  sourceLine?: number;
}

export interface HeadingRef {
  level: number;
  text: string;
  /** character offset */
  from: number;
}

export interface TagRef {
  /** without '#' */
  tag: string;
  from: number;
}

/** A `^block-id` reference target found inside a note (R13). */
export interface BlockRef {
  /** block id WITHOUT the '^' */
  id: string;
  /** span of the whole block (paragraph approximation) INCLUDING the marker */
  from: number;
  to: number;
}

/**
 * An explicit anchor recorded by the AsciiDoc Tier 1 regex scan (A4).
 *  - `explicit` — a `[[id]]` standalone anchor;
 *  - `block`    — a block id on an attribute line (`[#id, ...]`) or an
 *    inline `anchor:id[]` macro;
 *  - `section`  — reserved for a Tier 2 AST heading-id backfill; the Tier 1
 *    scan does NOT generate Asciidoctor-style heading ids.
 * `exact` is false on the Tier 1 layer: section ids are approximated, and
 * anything sitting inside an `unknown`/inactive conditional block must not be
 * treated as a confirmed-existing anchor by the reference check (A5 gate).
 */
export interface AnchorRef {
  id: string;
  /** character offset of the anchor in the file */
  from: number;
  /** 1-based source line, recorded at parse time */
  line: number;
  kind: "explicit" | "section" | "block";
  exact: boolean;
  /** A4: true when the anchor sits inside an `ifdef`/`ifndef`/`ifeval` block
   *  whose scope Tier 1 could not confirm active. Such anchors are recorded for
   *  the "possible anchors" view but must not be treated as confirmed-present
   *  by the reference check. */
  conditional?: boolean;
}

/** One `ifdef`/`ifndef`/`ifeval` directive seen during the Tier 1 scan (A4). */
export interface ConditionState {
  kind: "ifdef" | "ifndef" | "ifeval";
  /** raw expression after `::` (the attribute name, or the ifeval expression) */
  expression: string;
  /**
   * `active` — the directive's content is in scope;
   * `inactive` — the condition matched but its content is out of scope;
   * `unknown` — the attribute is undefined or the expression cannot be
   *   statically evaluated (ifeval expressions are never evaluated by Tier 1).
   */
  state: "active" | "inactive" | "unknown";
  /** character offset of the directive line start */
  from: number;
  /** 1-based source line */
  line: number;
}

/** One `{attribute}` reference found in the AsciiDoc body (A4). */
export interface AttributeUse {
  name: string;
  /** undefined when the referenced attribute was not declared (leave verbatim) */
  value?: string;
  /** character offset of the `{` */
  from: number;
  /** 1-based source line */
  line: number;
}

/** A `[^id]: content` footnote definition found in a note (R65, ㉘). */
export interface FootnoteRef {
  /** footnote id WITHOUT the '^' (e.g. "1", "note") */
  id: string;
  /** definition body text after `[^id]:` (original, un-masked) */
  content: string;
  /** char offset of the definition line start */
  from: number;
  /** char offset of the definition line end (R127, for compat FootnoteCache.position) */
  to: number;
}

/** An inline `[^id]` footnote reference marker in the body (R127). Distinct from the
 *  definition: references are scanned on the masked content (code/frontmatter excluded). */
export interface FootnoteRefMark {
  /** footnote id WITHOUT the '^' */
  id: string;
  /** char offset of the `[` */
  from: number;
  /** char offset just past the `]` */
  to: number;
}

/** Parsed metadata for a single markdown file. */
export interface NoteMetadata {
  path: string;
  links: LinkRef[];
  tags: TagRef[];
  headings: HeadingRef[];
  /** `^block-id` targets, document order; duplicate ids keep the LAST one */
  blocks: BlockRef[];
  /** R65: `[^id]: content` footnote definitions, document order */
  footnotes: FootnoteRef[];
  /** R127: inline `[^id]` footnote reference markers in the body, document order */
  footnoteRefs: FootnoteRefMark[];
  /** YAML frontmatter, if the file starts with a --- block */
  frontmatter?: FrontmatterData;
  /** alternative names from frontmatter `aliases:` — participate in link resolution */
  aliases: string[];
  /** plain-text-ish content used for search previews */
  contentLength: number;
  /** A4: explicit anchors recorded by the AsciiDoc Tier 1 scan. Optional and
   *  defaulted to `[]` on read - hydrated metadata written before A4 omits it. */
  anchors?: AnchorRef[];
  /** A4: ifdef/ifndef/ifeval directives with their scan-time state. */
  conditions?: ConditionState[];
  /** A4: declared `:name: value` attributes (header + body), lower-cased keys.
   *  An unset `:name!:` drops the key here; see `unsetAttributes` for the trace. */
  adocAttributes?: Record<string, string>;
  /** A4: `{attribute}` references seen in the body; undefined `value` marks an
   *  unresolved placeholder. */
  attributeUses?: AttributeUse[];
  /** A4: attribute names unset via `:name!:` (trace only; tier 1 does not
   *  evaluate cross-file attribute inheritance). */
  unsetAttributes?: string[];
}

export interface BacklinkEntry {
  /** the file that links TO the queried file */
  sourcePath: string;
  /** snippet of surrounding text for each occurrence */
  contexts: Array<{ snippet: string; from: number }>;
}

export interface GraphNode {
  id: string; // path for resolved files, "unresolved:<name>" otherwise
  label: string;
  /** resolved = an existing file; unresolved = linked but missing */
  resolved: boolean;
  /** number of connections, useful for sizing */
  degree: number;
  /**
   * File modification time (epoch ms) carried from vault metadata for the
   * note's source file. Optional: absent/0 means the metadata layer could not
   * supply a time, and time-based coloring/filtering degrades gracefully
   * (unknown bucket, never filtered out). Tag/attachment nodes carry no mtime.
   */
  mtime?: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  /** T-070 (D-19 B): edge pointing at an unresolved/missing target. This is the
   *  ONLY extra edge member this round — other edge types stay out of scope. */
  kind?: "broken";
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SearchResultItem {
  path: string;
  basename: string;
  matches: Array<{ line: number; text: string; from: number; to: number }>;
  score: number;
}

/** Frontmatter properties parsed from a leading YAML block. */
export interface FrontmatterData {
  /** raw key -> scalar/list (string values only; minimal YAML subset) */
  fields: Record<string, string | string[]>;
  /** character span of the whole block including both --- fences */
  from: number;
  to: number;
}

/** Workspace */
/**
 * "live"    — Obsidian-style live preview (default editing mode)
 * "source"  — plain markdown source editing
 * "preview" — rendered reading view
 */
export type ViewMode = "live" | "source" | "preview";

export interface TabState {
  id: string;
  /** "markdown" tabs show an editable file; "graph" shows global graph; R102
   *  "attachment" shows a non-md file READ-ONLY (image/binary, never autosaved);
   *  R211/R212 "backlinks"/"outgoinglinks"/"outline" show that panel in the main
   *  area (fileless singletons, like graph — see workspace.isFilelessSingletonView). */
  viewType: "markdown" | "graph" | "graphgpu" | "attachment" | "backlinks" | "outgoinglinks" | "outline" | "docaudit" | "bilingualalign" | "refcheck" | "vaulthealth";
  filePath: string | null;
  mode: ViewMode;
  title: string;
  /** R39: a pinned tab is not replaced by openFile — links/navigation open a new
   *  tab instead. Persisted; absent = not pinned. */
  pinned?: boolean;
}

/** Built-in panel ids plus dynamic sidebar-panel ids (plugin contributions, R5).
 *  `(string & {})` keeps the literal autocomplete while accepting any string. */
export type LeftPanelKind = "explorer" | "search" | "bookmarks" | "review" | (string & {});
export type RightPanelKind =
  | "backlinks"
  | "outline"
  | "outgoinglinks"
  | "footnotes"
  | "allproperties"
  | "fileproperties"
  | "tags"
  | "ai"
  | "calendar"
  | "syntax-guide"
  | "recent"
  | (string & {});
export type ModalKind = "palette" | "switcher" | "quick-capture" | "settings" | "templates" | "workspaces" | "recovery" | "slides" | "vaultswitcher" | null;
export type ThemeKind = "dark" | "light" | "system";

/** Pane tree (split panes). "row" = children side by side, "column" = stacked. */
export type SplitDirection = "row" | "column";

export interface PaneLeaf {
  kind: "leaf";
  id: string;
  tabs: TabState[];
  activeTabId: string | null;
  /** R254: Obsidian "Stack tabs" — when true this tab group renders ALL its tabs
   *  simultaneously as a horizontal cascade (vs only the active tab). Additive &
   *  optional; absent = false = today's single-tab rendering. Persisted via
   *  sanitizeNode's leaf branch (must be read there or it's lost on reload). */
  stacked?: boolean;
}

export interface PaneSplit {
  kind: "split";
  id: string;
  direction: SplitDirection;
  /** always >= 2 children once normalized */
  children: PaneNode[];
  /** flex fractions, same length as children, each in (0,1), summing to ~1 */
  sizes: number[];
}

export type PaneNode = PaneLeaf | PaneSplit;

export interface WorkspaceState {
  /** pane tree; always contains at least one leaf */
  root: PaneNode;
  /** id of the focused PaneLeaf — tab-level ops target this pane */
  activePaneId: string;
  leftPanel: LeftPanelKind;
  rightPanel: RightPanelKind;
  leftSidebarOpen: boolean;
  rightSidebarOpen: boolean;
  /** sidebar widths in px (user-resizable) */
  leftWidth: number;
  rightWidth: number;
  modal: ModalKind;
  theme: ThemeKind;
  /** editor font size in px */
  fontSize: number;
}

export interface Command {
  id: string;
  /** Display name. A thunk (R8) resolves through the i18n layer at render time —
   *  use `getCommandName(cmd)` from core/commands to read it. Plain strings stay
   *  valid (compat plugins register strings). */
  name: string | (() => string);
  /** e.g. "Ctrl+P" — display + matching key, Mod = Ctrl on Windows */
  hotkey?: string;
  callback: () => void;
  /**
   * Context check: when it returns false the palette hides the command and
   * hotkeys skip it (compat editorCallback variants). Must be side-effect free.
   */
  available?: () => boolean;
}
