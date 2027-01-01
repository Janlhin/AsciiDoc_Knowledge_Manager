// @vitest-environment jsdom
/**
 * Issue #396 — per-file reading breakpoint (cursor line + column + scrollTop).
 *
 * Covers the `geode.cursor.<path>` localStorage contract (mirroring foldStore),
 * line/column encoding that survives external edits, clamping when the document
 * shortens, view restore/capture, stale-key cleanup, capacity cap and the
 * manual "jump back to last position" command.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { rememberCursorPerFile, setRememberCursorPerFile } from "@core/appearance";
import {
  CURSOR_KEY_PREFIX,
  cursorInfoFromState,
  cursorKeyFor,
  loadCursorInfo,
  MAX_CURSOR_ENTRIES,
  pruneCursorInfos,
  resolveCursorInfo,
  saveCursorInfo,
  type CursorInfo,
} from "@core/cursorStore";
import { CommandRegistry } from "@core/commands";
import { applyCursorInfo, cursorPersistence } from "@features/editor/cursorPersistence";
import { registerEditorCommands, type EditorCommandsApp } from "@features/editor/editorCommands";

const stateFor = (doc: string, pos = 0) =>
  EditorState.create({ doc, selection: { anchor: pos } });

beforeEach(() => {
  localStorage.clear();
  setRememberCursorPerFile(true);
});

afterEach(() => {
  localStorage.clear();
  setRememberCursorPerFile(true);
});

describe("geode.cursor.<path> persistence", () => {
  it("saves and loads under the per-file key", () => {
    const info: CursorInfo = { line: 12, column: 5, scrollTop: 340 };
    saveCursorInfo("notes/long.md", info);

    expect(localStorage.getItem(cursorKeyFor("notes/long.md"))).toBe(JSON.stringify(info));
    expect(localStorage.getItem(CURSOR_KEY_PREFIX + "notes/long.md")).toBe(JSON.stringify(info));
    expect(loadCursorInfo("notes/long.md")).toEqual(info);
    expect(loadCursorInfo("notes/other.md")).toBeNull();
  });

  it("removes the key for origin or null, and rejects malformed entries", () => {
    saveCursorInfo("a.md", { line: 3, column: 1, scrollTop: 20 });
    saveCursorInfo("a.md", null);
    expect(localStorage.getItem(cursorKeyFor("a.md"))).toBeNull();

    saveCursorInfo("a.md", { line: 2, column: 0, scrollTop: 0 });
    saveCursorInfo("a.md", { line: 0, column: 0, scrollTop: 0 });
    expect(localStorage.getItem(cursorKeyFor("a.md"))).toBeNull();

    for (const bad of [
      "not json",
      "{}",
      JSON.stringify({ line: -1, column: 0, scrollTop: 0 }),
      JSON.stringify({ line: 1.5, column: 0, scrollTop: 0 }),
      JSON.stringify({ line: 0, column: NaN, scrollTop: 0 }),
      JSON.stringify({ line: 0, column: 0, scrollTop: -5 }),
    ]) {
      localStorage.setItem(cursorKeyFor("bad.md"), bad);
      expect(loadCursorInfo("bad.md")).toBeNull();
    }
  });

  it("stores line + inline offset rather than a raw document offset", () => {
    const doc = "aaa\nbbbbbb\ncccc";
    // offset 12 = line 2 ("cccc"), column 1
    const info = cursorInfoFromState(stateFor(doc, 12), 87.4);
    expect(info).toEqual({ line: 2, column: 1, scrollTop: 87 });
    expect(resolveCursorInfo(stateFor(doc), info)).toEqual({ pos: 12, scrollTop: 87 });
  });

  it("clamps to the last line and last column when the document shortens", () => {
    const saved: CursorInfo = { line: 20, column: 30, scrollTop: 999 };
    const doc = "one\ntwo";
    expect(resolveCursorInfo(stateFor(doc), saved)).toEqual({ pos: 7, scrollTop: 999 });
    expect(resolveCursorInfo(stateFor("x"), saved)).toEqual({ pos: 1, scrollTop: 999 });
    expect(resolveCursorInfo(stateFor(""), saved)).toEqual({ pos: 0, scrollTop: 999 });
  });

  it("clamps an over-long inline offset to the end of the saved line", () => {
    const saved: CursorInfo = { line: 2, column: 99, scrollTop: 0 };
    // "a\nbbbb\ncc": line 2 is [7, 9)
    expect(resolveCursorInfo(stateFor("a\nbbbb\ncc"), saved)).toEqual({ pos: 9, scrollTop: 0 });
  });

  it("keeps the line number when lines are inserted above the breakpoint", () => {
    const saved: CursorInfo = { line: 4, column: 2, scrollTop: 120 };
    const doc = "new\nnew\n" + "l0\nl1\nl2\nl3\nl4-long\nl6";
    // line 0..1 are new, line 4 is "l2" starting at offset 14, +2 = 16
    expect(resolveCursorInfo(stateFor(doc), saved)).toEqual({ pos: 16, scrollTop: 120 });
  });

  it("defends against tampered negative / NaN values", () => {
    expect(resolveCursorInfo(stateFor("abc\ndef"), { line: -3, column: -2, scrollTop: -9 })).toEqual({
      pos: 0,
      scrollTop: 0,
    });
    expect(resolveCursorInfo(stateFor("abc\ndef"), { line: NaN, column: NaN, scrollTop: NaN })).toEqual({
      pos: 0,
      scrollTop: 0,
    });
  });

  it("prunes stale keys and enforces the capacity cap", () => {
    for (let i = 0; i < MAX_CURSOR_ENTRIES + 10; i++) {
      saveCursorInfo(`old/note-${i}.md`, { line: 1, column: 0, scrollTop: 10 });
    }
    const removed = pruneCursorInfos(new Set(["keep.md"]));
    expect(removed).toBeGreaterThan(0);
    const remaining = Object.keys(localStorage).filter((k) => k.startsWith(CURSOR_KEY_PREFIX));
    expect(remaining.length).toBeLessThanOrEqual(MAX_CURSOR_ENTRIES);
    expect(remaining.every((k) => k !== cursorKeyFor("old/note-0.md"))).toBe(true);
  });
});

describe("editor view restore and capture", () => {
  function mount(doc: string) {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({ state: stateFor(doc), parent });
    return {
      view,
      dispose: () => {
        view.destroy();
        parent.remove();
      },
    };
  }

  it("applyCursorInfo restores selection and scrollTop", () => {
    const env = mount("a\nb\nc\nd\ne\nf");
    const info: CursorInfo = { line: 3, column: 1, scrollTop: 42 };
    applyCursorInfo(env.view, info);
    expect(env.view.state.selection.main.head).toBe(7);
    expect(env.view.scrollDOM.scrollTop).toBe(42);
    env.dispose();
  });

  it("captures cursor + scroll on user updates and flushes on destroy", async () => {
    vi.useFakeTimers();
    try {
      const env = mount("one\ntwo\nthree");
      const view = new EditorView({
        state: EditorState.create({ doc: "one\ntwo\nthree", extensions: [cursorPersistence(() => "capture.md")] }),
        parent: document.createElement("div"),
      });
      view.dispatch({ selection: { anchor: 9 } });
      view.scrollDOM.scrollTop = 55;
      vi.advanceTimersByTime(450);
      expect(loadCursorInfo("capture.md")).toEqual({ line: 2, column: 1, scrollTop: 55 });

      // destroy flush covers immediate tab switch / close before the debounce fires
      view.dispatch({ selection: { anchor: 4 } });
      view.scrollDOM.scrollTop = 12;
      view.destroy();
      expect(loadCursorInfo("capture.md")).toEqual({ line: 1, column: 0, scrollTop: 12 });
      env.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not write breakpoints when the setting is off", () => {
    setRememberCursorPerFile(false);
    const view = new EditorView({
      state: EditorState.create({ doc: "one\ntwo", extensions: [cursorPersistence(() => "off.md")] }),
      parent: document.createElement("div"),
    });
    view.dispatch({ selection: { anchor: 4 } });
    view.destroy();
    expect(localStorage.getItem(cursorKeyFor("off.md"))).toBeNull();
    expect(rememberCursorPerFile.get()).toBe(false);
  });
});

describe("editor:jump-to-last-position command", () => {
  it("is active-file gated and restores the saved breakpoint", () => {
    const commands = new CommandRegistry();
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({ state: stateFor("l0\nl1\nl2\nl3\nl4"), parent });
    const app = {
      commands,
      documents: { getActiveView: () => ({ path: "active.md", view }) },
      workspace: { getActiveFile: () => "active.md" },
      vault: {},
      metadata: {},
      events: { on: () => () => {} },
    } as unknown as EditorCommandsApp;
    const disposers = registerEditorCommands(app);
    const cmd = commands.list().find((c) => c.id === "editor:jump-to-last-position");
    expect(cmd).toBeDefined();
    expect(cmd?.available?.()).toBe(true);

    saveCursorInfo("active.md", { line: 3, column: 2, scrollTop: 64 });
    commands.execute("editor:jump-to-last-position");
    expect(view.state.selection.main.head).toBe(11); // "l0\nl1\nl2\nl3\nl4" → line 3 starts at 9, +2
    expect(view.scrollDOM.scrollTop).toBe(64);

    // background latched view must not be jumped
    app.workspace.getActiveFile = () => "other.md";
    expect(cmd?.available?.()).toBe(false);
    commands.execute("editor:jump-to-last-position");

    for (const d of disposers) d();
    view.destroy();
    parent.remove();
  });
});
