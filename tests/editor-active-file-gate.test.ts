/**
 * Issue #450 — the six fold/focus commands must use the same active-FILE gate
 * as the other editor commands, never the latched documents.getActiveView().
 * A background pane's EditorView can stay reported as active while a preview /
 * graph / attachment tab is the workspace-active tab.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { CommandRegistry } from "@core/commands";
import { registerEditorCommands, type EditorCommandsApp } from "../src/features/editor/editorCommands";

const fold = vi.hoisted(() => ({
  foldAllInView: vi.fn(),
  foldAtCursor: vi.fn(),
  toggleFoldAtCursor: vi.fn(),
  unfoldAllInView: vi.fn(),
  unfoldAtCursor: vi.fn(),
}));

vi.mock("@features/editor/folding", () => fold);

const COMMANDS = [
  "editor:toggle-fold",
  "editor:fold-all",
  "editor:unfold-all",
  "editor:fold",
  "editor:unfold",
  "editor:focus",
] as const;

function harness(activeFile: string | null, reportedViewPath: string | null) {
  const commands = new CommandRegistry();
  const view = { focus: vi.fn() } as unknown as EditorView;
  const app = {
    commands,
    documents: {
      getActiveView: () => (reportedViewPath ? { path: reportedViewPath, view } : null),
    },
    workspace: { getActiveFile: () => activeFile },
    vault: {},
    metadata: {},
    events: { on: () => () => {} },
  } as unknown as EditorCommandsApp;
  const disposers = registerEditorCommands(app);
  const byId = new Map(commands.list().map((c) => [c.id, c]));
  return { commands, byId, view, disposers };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("editor fold/focus active-file gate (issue #450)", () => {
  it("is unavailable and no-ops when a background pane's view is latched under a non-editor tab", () => {
    const h = harness(null, "background.md");
    for (const id of COMMANDS) expect(h.byId.get(id)?.available?.()).toBe(false);
    for (const id of COMMANDS) h.commands.execute(id);
    expect(fold.toggleFoldAtCursor).not.toHaveBeenCalled();
    expect(fold.foldAllInView).not.toHaveBeenCalled();
    expect(fold.unfoldAllInView).not.toHaveBeenCalled();
    expect(fold.foldAtCursor).not.toHaveBeenCalled();
    expect(fold.unfoldAtCursor).not.toHaveBeenCalled();
    expect(h.view.focus).not.toHaveBeenCalled();
  });

  it("is unavailable and no-ops when the latched view belongs to another file", () => {
    const h = harness("active.md", "background.md");
    for (const id of COMMANDS) expect(h.byId.get(id)?.available?.()).toBe(false);
    for (const id of COMMANDS) h.commands.execute(id);
    expect(Object.values(fold).every((fn) => fn.mock.calls.length === 0)).toBe(true);
    expect(h.view.focus).not.toHaveBeenCalled();
  });

  it("routes every command to the active file's view when it matches", () => {
    const h = harness("active.md", "active.md");
    for (const id of COMMANDS) expect(h.byId.get(id)?.available?.()).toBe(true);
    for (const id of COMMANDS) h.commands.execute(id);
    expect(fold.toggleFoldAtCursor).toHaveBeenCalledExactlyOnceWith(h.view);
    expect(fold.foldAllInView).toHaveBeenCalledExactlyOnceWith(h.view);
    expect(fold.unfoldAllInView).toHaveBeenCalledExactlyOnceWith(h.view);
    expect(fold.foldAtCursor).toHaveBeenCalledExactlyOnceWith(h.view);
    expect(fold.unfoldAtCursor).toHaveBeenCalledExactlyOnceWith(h.view);
    expect(h.view.focus).toHaveBeenCalledTimes(1);
  });
});
