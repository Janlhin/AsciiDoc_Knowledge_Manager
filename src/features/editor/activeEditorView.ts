/**
 * Issue #70 — shared active-editor resolution for editor-owning commands.
 *
 * The reported active view can go stale (a background pane's live editor while
 * a preview/graph/attachment tab is active): writing through it would edit a
 * NON-active file. This helper gates on the workspace-active file, so every
 * command that mutates the buffer or reads its selection sees the same rule.
 *
 * Both the full GeodeApp and the PluginManager AppHandle satisfy the Pick
 * below, so the helper works from shell code and from builtin plugins alike.
 */
import type { EditorView } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";

/** Active editor reported for the workspace-active file: live view + its path. */
export interface ActiveFileEditorView {
  view: EditorView;
  path: string;
}

/** The reported active editor view, but only when it belongs to the
 *  workspace-active tab's file; null otherwise. */
export function getActiveFileEditorView(
  app: Pick<GeodeApp, "documents" | "workspace">,
): ActiveFileEditorView | null {
  const active = app.documents.getActiveView();
  if (!active || active.path !== app.workspace.getActiveFile()) return null;
  return active;
}
