/**
 * Issue #70 — the editor feature owns its command contribution.
 *
 * The inline editor command set (fold/properties/metadata/date/merge toggles)
 * and the per-CodeMirror registrar suites (format / block-ref / motion /
 * edit / link / table / search) keep their ids, name keys, availability
 * gates, hotkeys and callback behaviour unchanged; only the owner moved from
 * App.tsx's boot effect to this registrar, called by the `editor` builtin
 * plugin's onload.
 *
 * The view getter stays lazy: plugins load before React mounts any editor, so
 * the active-FILE view must resolve at call time, never at onload time.
 */
import type { GeodeApp } from "@app/AppContext";
import {
  showLineNumbers,
  setShowLineNumbers,
  readableLineLength,
  setReadableLineLength,
  spellcheckEnabled,
  setSpellcheckEnabled,
} from "@core/appearance";
import { parseProperties, buildClearProperties } from "@core/properties";
import { loadCursorInfo } from "@core/cursorStore";
import { applyCursorInfo } from "./cursorPersistence";
import { expandTemplate } from "@core/templates";
import { mergeTargetMode } from "@core/noteMerge";
import { t } from "@core/i18n";
import {
  foldAllInView,
  foldAtCursor,
  toggleFoldAtCursor,
  unfoldAllInView,
  unfoldAtCursor,
} from "./folding";
import { togglePropertiesFold } from "./foldProperties";
import { registerFormatCommands } from "./formatCommands";
import { registerBlockRefCommands } from "./blockRefCommands";
import { registerEditorMotionCommands } from "./editorMotionCommands";
import { registerEditorBlockCommands } from "./editorBlockCommands";
import { registerEditorEditCommands } from "./editorEditCommands";
import { registerLinkCommands } from "./linkCommands";
import { registerTableCommands } from "./tableCommands";
import { registerSearchCommands } from "./searchCommands";

/** The app bundle slice the editor commands read (the PluginManager AppHandle
 *  and the full GeodeApp both satisfy it). */
export type EditorCommandsApp = Pick<
  GeodeApp,
  "vault" | "metadata" | "workspace" | "commands" | "events" | "documents"
>;

/** The reported active editor view, but only when it belongs to the
 *  workspace-active tab's file. The raw report is a latched field that can go
 *  stale (a background pane's live editor while a preview/graph tab is active)
 *  — writing through it would edit a NON-active file (R23 review major DS-1). */
function activeFileEditorView(app: EditorCommandsApp) {
  const active = app.documents.getActiveView();
  if (!active || active.path !== app.workspace.getActiveFile()) return null;
  return active;
}

/** Insert the formatted current date/time at the active editor's selection
 *  (R23 insert-date / insert-time commands). Routing through expandTemplate
 *  keeps the format consumption (trim, empty = default) in core/templates —
 *  the replaced value is never re-scanned (single pass). */
function insertNowAtSelection(
  app: EditorCommandsApp,
  variable: "{{date}}" | "{{time}}",
): void {
  const active = activeFileEditorView(app);
  if (!active) return;
  const insert = expandTemplate(variable, { title: "", now: new Date() });
  const main = active.view.state.selection.main;
  // single transaction: replaces a non-empty selection, cursor lands at the
  // end of the inserted text
  active.view.dispatch({
    changes: { from: main.from, to: main.to, insert },
    selection: { anchor: main.from + insert.length },
  });
}

/** Register the whole editor command set. Returns disposers for the shell's
 *  registration-effect cleanup; the plugin's AppHandle Proxy tracks them on
 *  its own, so disable() unregisters everything with no explicit onunload. */
export function registerEditorCommands(app: EditorCommandsApp): Array<() => void> {
  const getView = () => activeFileEditorView(app)?.view ?? null;
  const getActive = () => activeFileEditorView(app);

  return [
    app.commands.register({
      id: "editor:toggle-fold-properties",
      name: () => t("cmd.toggleFoldProperties"),
      // only when the active note actually has a properties block — otherwise the
      // toggle would store fold state for a path with no panel, hiding a later-added
      // property (review fix). parseProperties matches the panel's own render gate.
      available: () => {
        const a = activeFileEditorView(app);
        return a !== null && parseProperties(a.view.state.doc.toString()) !== null;
      },
      callback: () => {
        const active = activeFileEditorView(app);
        if (active && parseProperties(active.view.state.doc.toString()) !== null) {
          togglePropertiesFold(active.path);
        }
      },
    }),
    // R185 (G3 partial→done): view/appearance toggle commands — flip an existing
    // appearance setting via its setter (pure display: line-number gutter / line
    // width / spellcheck attr / ribbon — no document/vault write). Mirrors Obsidian's
    // "Toggle line numbers" etc. which previously had a settings switch but no command.
    app.commands.register({
      id: "editor:toggle-line-numbers",
      name: () => t("cmd.toggleLineNumbers"),
      callback: () => setShowLineNumbers(!showLineNumbers.get()),
    }),
    app.commands.register({
      id: "editor:toggle-readable-line-length",
      name: () => t("cmd.toggleReadableLineLength"),
      callback: () => setReadableLineLength(!readableLineLength.get()),
    }),
    app.commands.register({
      id: "editor:toggle-spellcheck",
      name: () => t("cmd.toggleSpellcheck"),
      callback: () => setSpellcheckEnabled(!spellcheckEnabled.get()),
    }),
    // Fold/focus commands are active-FILE gated too (issue #450): the raw
    // documents.getActiveView() latch can point at a background pane's editor
    // while a preview/graph/attachment tab is active.
    app.commands.register({
      id: "editor:toggle-fold",
      name: () => t("cmd.toggleFold"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (active) toggleFoldAtCursor(active.view);
      },
    }),
    app.commands.register({
      id: "editor:fold-all",
      name: () => t("cmd.foldAll"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (active) foldAllInView(active.view);
      },
    }),
    app.commands.register({
      id: "editor:unfold-all",
      name: () => t("cmd.unfoldAll"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (active) unfoldAllInView(active.view);
      },
    }),
    app.commands.register({
      id: "editor:fold",
      name: () => t("cmd.fold"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (active) foldAtCursor(active.view);
      },
    }),
    app.commands.register({
      id: "editor:unfold",
      name: () => t("cmd.unfold"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (active) unfoldAtCursor(active.view);
      },
    }),
    // R238: move keyboard focus to the active editor (Obsidian "Focus on the editor").
    app.commands.register({
      id: "editor:focus",
      name: () => t("cmd.focusEditor"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (active) active.view.focus();
      },
    }),
    // #396: manual "jump back to last position" — re-applies the saved
    // per-file breakpoint even if auto-restore was skipped/overridden.
    app.commands.register({
      id: "editor:jump-to-last-position",
      name: () => t("cmd.jumpToLastPosition"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        if (!active) return;
        const info = loadCursorInfo(active.path);
        if (info) applyCursorInfo(active.view, info);
      },
    }),
    app.commands.register({
      id: "editor:add-property",
      name: () => t("cmd.addProperty"),
      hotkey: "Mod+;",
      callback: () => {
        // no file in the active tab → no-op (contract)
        const tab = app.workspace.getActiveTab();
        if (!tab || !tab.filePath) return;
        // source mode has no panel — flip to live first (contract); a
        // hidden/source DISPLAY setting also has no panel — the command is
        // an explicit edit intent, so flip the setting to visible too
        // (R22 review fix INT-2: otherwise the request hangs unconsumed)
        if (tab.mode === "source") app.workspace.setTabMode(tab.id, "live");
        if (app.workspace.propertiesInDocument.get() !== "visible") {
          app.workspace.setPropertiesInDocument("visible");
        }
        // one-shot request (revealTarget shape): the matching panel may not
        // be MOUNTED yet when the mode just flipped — it consumes the
        // request after mount, creates an empty frontmatter block when
        // missing and focuses the add-name input
        app.workspace.requestAddProperty(tab.id, tab.filePath);
      },
    }),
    app.commands.register({
      // R196: Obsidian editor:add-alias — add (or focus) an "aliases" property and focus
      // its value. Mirrors add-property's flip-to-editable flow, passing the property key.
      id: "editor:add-alias",
      name: () => t("cmd.addAlias"),
      callback: () => {
        const tab = app.workspace.getActiveTab();
        if (!tab || !tab.filePath) return;
        if (tab.mode === "source") app.workspace.setTabMode(tab.id, "live");
        if (app.workspace.propertiesInDocument.get() !== "visible") {
          app.workspace.setPropertiesInDocument("visible");
        }
        app.workspace.requestAddProperty(tab.id, tab.filePath, "aliases");
      },
    }),
    app.commands.register({
      // R196: Obsidian editor:add-tag — add (or focus) a "tags" property and focus its value.
      id: "editor:add-tag",
      name: () => t("cmd.addTag"),
      callback: () => {
        const tab = app.workspace.getActiveTab();
        if (!tab || !tab.filePath) return;
        if (tab.mode === "source") app.workspace.setTabMode(tab.id, "live");
        if (app.workspace.propertiesInDocument.get() !== "visible") {
          app.workspace.setPropertiesInDocument("visible");
        }
        app.workspace.requestAddProperty(tab.id, tab.filePath, "tags");
      },
    }),
    app.commands.register({
      // R194: Obsidian editor:clear-metadata-properties — remove the whole frontmatter
      // block. Reuses the R22-vetted properties bounds; the change is a normal CM
      // transaction (undoable, dirty → autosave). No-op when there are no properties.
      id: "editor:clear-metadata-properties",
      name: () => t("cmd.clearProperties"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => {
        const active = activeFileEditorView(app);
        const view = active?.view;
        if (!view) return;
        const edit = buildClearProperties(view.state.doc.toString(), active.path);
        if (!edit) return;
        view.dispatch({ changes: { from: edit.from, to: edit.to, insert: edit.insert }, userEvent: "input" });
        view.focus();
      },
    }),
    app.commands.register({
      id: "editor:insert-date",
      name: () => t("cmd.insertDate"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => insertNowAtSelection(app, "{{date}}"),
    }),
    app.commands.register({
      id: "editor:insert-time",
      name: () => t("cmd.insertTime"),
      available: () => activeFileEditorView(app) !== null,
      callback: () => insertNowAtSelection(app, "{{time}}"),
    }),
    app.commands.register({
      // R47: merge the active file INTO a picked target. The switcher reads
      // mergeTargetMode on mount and turns a file pick into a merge (#⑬).
      id: "editor:merge-file",
      name: () => t("cmd.mergeFile"),
      available: () => app.workspace.getActiveFile() !== null,
      callback: () => {
        const src = app.workspace.getActiveFile();
        if (!src) return;
        // if the switcher is already open, openModal("switcher") won't remount it
        // (so it wouldn't snapshot merge mode) AND mergeTargetMode would leak into
        // the NEXT plain switcher open → a surprise merge. No-op instead (R47 review).
        if (app.workspace.state.get().modal === "switcher") return;
        mergeTargetMode.set(src);
        app.workspace.openModal("switcher");
      },
    }),
    // R33 markdown formatting commands (bold/italic/link + toggle heading/quote/
    // code/callout/list). getView resolves the ACTIVE-FILE view only (R23 DS-1):
    // a format command never mutates a background/non-active file.
    ...registerFormatCommands(app, getView),
    ...registerBlockRefCommands(app, getView),
    ...registerEditorMotionCommands(app, getView),
    ...registerEditorBlockCommands(app, getView),
    ...registerEditorEditCommands(app, getView),
    // R201: follow-link (⌥Enter) / open-link-in-new-leaf (⌘Enter) — need the path too
    ...registerLinkCommands(app, getActive),
    // R206 / #393: GFM and flat AsciiDoc `|===` table structural edits
    ...registerTableCommands(app, getActive),
    // R34 in-editor find/replace commands (Mod+F search; replace = no default key,
    // macOS reserves Cmd+H). Same active-file gating as format commands.
    ...registerSearchCommands(app, getView),
  ];
}
