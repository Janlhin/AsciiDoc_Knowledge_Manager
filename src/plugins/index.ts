import type { GeodePlugin } from "@core/plugins";
import { backlinkCountPlugin } from "./backlink-count";
import { dailyNotePlugin } from "./daily-note";
import { randomNotePlugin } from "./random-note";
import { uniqueNotePlugin } from "./unique-note";
import { wordCountPlugin } from "./word-count";
import { pagePreviewPlugin } from "./page-preview";
import { noteComposerPlugin } from "./note-composer";
import { commandPalettePlugin } from "./command-palette";
import { quickSwitcherPlugin } from "./quick-switcher";
import { templatesPlugin } from "./templates";
import { slidesPlugin } from "./slides";
import { workspacesPlugin } from "./workspaces";
import { fileRecoveryPlugin } from "./file-recovery";
import { fileExplorerPlugin } from "./file-explorer";
import { tagsPlugin } from "./tags";
import { outgoingLinksPlugin } from "./outgoing-links";
import { outlinePlugin } from "./outline";
import { backlinksPlugin } from "./backlinks";
import { graphPlugin } from "./graph";
import { readerTtsPlugin } from "./reader-tts";
import { footnotesPlugin } from "./footnotes";
import { propertiesPlugin } from "./properties";
import { calendarPlugin } from "./calendar";
import { aiPlugin } from "./ai";
import { searchPlugin } from "./search";
import { bookmarksPlugin } from "./bookmarks";
import { attachmentPlugin } from "./attachment";
import { editorPlugin } from "./editor";
import { docAuditPlugin } from "./doc-audit";
import { bilingualAlignPlugin } from "./bilingual-align";
import { refCheckPlugin } from "./ref-check";
import { exportPlugin } from "./export";
import { syntaxGuidePlugin } from "./syntax-guide";

/**
 * Built-in plugins, compiled into the app and registered at startup.
 * External scripts can register more at runtime via window.geode.registerPlugin.
 */
export const BUILTIN_PLUGINS: GeodePlugin[] = [
  wordCountPlugin,
  backlinkCountPlugin,
  dailyNotePlugin,
  randomNotePlugin,
  uniqueNotePlugin,
  pagePreviewPlugin,
  noteComposerPlugin,
  commandPalettePlugin,
  quickSwitcherPlugin,
  templatesPlugin,
  slidesPlugin,
  workspacesPlugin,
  fileRecoveryPlugin,
  fileExplorerPlugin,
  tagsPlugin,
  outgoingLinksPlugin,
  outlinePlugin,
  backlinksPlugin,
  graphPlugin,
  readerTtsPlugin,
  footnotesPlugin,
  propertiesPlugin,
  calendarPlugin,
  aiPlugin,
  searchPlugin,
  bookmarksPlugin,
  attachmentPlugin,
  editorPlugin,
  docAuditPlugin,
  bilingualAlignPlugin,
  refCheckPlugin,
  exportPlugin,
  syntaxGuidePlugin,
];