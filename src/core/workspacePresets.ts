/**
 * Issue #474 — built-in workspace preset layouts ("templates").
 *
 * A preset is materialized as a plain, opaque layout object with EXACTLY the
 * shape `WorkspaceBase.captureLayout()` produces (the same entries R45 stores
 * under `workspaces.<name>` in `.obsidian/workspaces.json`): no `theme` /
 * `fontSize` (appearance is global, not part of a workspace), `modal: null`,
 * and fresh plain-JSON values on every `buildWorkspacePreset()` call. Saved
 * through `saveWorkspaceLayout`, an entry is byte-for-byte what a captured
 * layout would be, so Obsidian reads the file back like any other layout and
 * `applyLayout` / `sanitizeState` round-trip it unchanged.
 *
 * Presets only describe LAYOUT (panes, sidebar panels, widths) — they stay
 * locale-independent; the display names live in the i18n dictionaries via
 * `nameKey` / `descKey`.
 */
import type { I18nKey } from "./i18n";
import type { TabState, WorkspaceState } from "./types";
import { sanitizeState } from "./workspace/persistence";

export const WORKSPACE_PRESET_IDS = ["writing", "compare", "review"] as const;
export type WorkspacePresetId = (typeof WORKSPACE_PRESET_IDS)[number];

/** Opaque layout shape: the persisted workspace minus the global appearance fields. */
export type WorkspacePresetLayout = Omit<WorkspaceState, "theme" | "fontSize">;

export interface WorkspacePresetDef {
  id: WorkspacePresetId;
  /** i18n key for the preset's display name (also the default saved workspace name). */
  nameKey: I18nKey;
  /** i18n key for the one-line layout description shown as the button tooltip. */
  descKey: I18nKey;
}

export const WORKSPACE_PRESETS: readonly WorkspacePresetDef[] = [
  { id: "writing", nameKey: "workspaces.preset.writing", descKey: "workspaces.preset.writingDesc" },
  { id: "compare", nameKey: "workspaces.preset.compare", descKey: "workspaces.preset.compareDesc" },
  { id: "review", nameKey: "workspaces.preset.review", descKey: "workspaces.preset.reviewDesc" },
];

export function isWorkspacePresetId(value: unknown): value is WorkspacePresetId {
  return typeof value === "string" && (WORKSPACE_PRESET_IDS as readonly string[]).includes(value);
}

/** Sidebar defaults shared by every preset (matches `layout.defaultState()`). */
const DEFAULT_WIDTHS = { leftWidth: 270, rightWidth: 290 } as const;

/** A blank editor tab — fileless markdown tab that `sanitizeState` keeps and
 *  `closeMissingFileTabs` never prunes; the first opened file replaces it in
 *  place (openFile's reuse branch). `"Untitled"` follows the app's new-note
 *  naming convention. */
function blankEditorTab(id: string): TabState {
  return { id, viewType: "markdown", filePath: null, mode: "source", title: "Untitled" };
}

/** Fileless main-area outline view — the outline panel placed in a pane of the
 *  main area (same tab shape `Workspace.openOutline()` creates). */
function outlineTab(id: string): TabState {
  return { id, viewType: "outline", filePath: null, mode: "preview", title: "Outline" };
}

function presetLayouts(): Record<WorkspacePresetId, () => WorkspacePresetLayout> {
  return {
    // 写作: outline on the left, editor on the right, right sidebar closed.
    writing: () => ({
      root: {
        kind: "split",
        id: "preset-writing-split",
        direction: "row",
        children: [
          {
            kind: "leaf",
            id: "preset-writing-outline",
            tabs: [outlineTab("preset-writing-outline-tab")],
            activeTabId: "preset-writing-outline-tab",
          },
          {
            kind: "leaf",
            id: "preset-writing-editor",
            tabs: [blankEditorTab("preset-writing-editor-tab")],
            activeTabId: "preset-writing-editor-tab",
          },
        ],
        sizes: [0.3, 0.7],
      },
      activePaneId: "preset-writing-editor",
      leftPanel: "explorer",
      rightPanel: "backlinks",
      leftSidebarOpen: false,
      rightSidebarOpen: false,
      ...DEFAULT_WIDTHS,
      modal: null,
    }),
    // 对照: two editor panes side by side, both sidebars closed.
    compare: () => ({
      root: {
        kind: "split",
        id: "preset-compare-split",
        direction: "row",
        children: [
          {
            kind: "leaf",
            id: "preset-compare-left",
            tabs: [blankEditorTab("preset-compare-left-tab")],
            activeTabId: "preset-compare-left-tab",
          },
          {
            kind: "leaf",
            id: "preset-compare-right",
            tabs: [blankEditorTab("preset-compare-right-tab")],
            activeTabId: "preset-compare-right-tab",
          },
        ],
        sizes: [0.5, 0.5],
      },
      activePaneId: "preset-compare-left",
      leftPanel: "explorer",
      rightPanel: "backlinks",
      leftSidebarOpen: false,
      rightSidebarOpen: false,
      ...DEFAULT_WIDTHS,
      modal: null,
    }),
    // 复习: single main pane, right sidebar open on backlinks, left sidebar closed.
    review: () => ({
      root: {
        kind: "leaf",
        id: "preset-review-pane",
        tabs: [blankEditorTab("preset-review-tab")],
        activeTabId: "preset-review-tab",
      },
      activePaneId: "preset-review-pane",
      leftPanel: "explorer",
      rightPanel: "backlinks",
      leftSidebarOpen: false,
      rightSidebarOpen: true,
      ...DEFAULT_WIDTHS,
      modal: null,
    }),
  };
}

/** Build a fresh opaque layout for `id` (plain JSON, isomorphic to a captured
 *  layout — see the module doc). */
export function buildWorkspacePreset(id: WorkspacePresetId): WorkspacePresetLayout {
  return presetLayouts()[id]();
}

/** Issue #474: does `raw` (an opaque layout from workspaces.json / a startup
 *  template) IS the compare preset's layout? Both sides run through the same
 *  `sanitizeState`, so the comparison is a structural fingerprint — and the
 *  global appearance fields (theme/fontSize) are stripped, because they are not
 *  part of a workspace layout (R45). Used to arm the compare preset's sync-scroll
 *  runtime (see features/editor/scrollSync.ts). */
export function isComparePresetLayout(raw: unknown): boolean {
  const key = (next: WorkspaceState): string => {
    const { theme: _theme, fontSize: _fontSize, ...rest } = next;
    return JSON.stringify(rest);
  };
  try {
    return key(sanitizeState(raw)) === key(sanitizeState(buildWorkspacePreset("compare")));
  } catch {
    return false;
  }
}
