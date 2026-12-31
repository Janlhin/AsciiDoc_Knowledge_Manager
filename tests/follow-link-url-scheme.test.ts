// @vitest-environment jsdom
/**
 * Issue #411 — editor:follow-link / open-link-in-new-leaf / open-link-in-new-split
 * must apply the same URL-scheme allowlist as the live-preview click handler
 * before handing an external target to `window.open`.
 */
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorCommandsApp } from "@features/editor/editorCommands";
import { followLinkAtCursor, type FollowMode } from "@features/editor/linkCommands";

const BLOCKED = [
  "javascript://alert(1)",
  "JaVaScRiPt://alert(1)",
  "  javascript://alert(1)",
  "javascript://%61lert(1)",
  "data://text/html,<script>alert(1)</script>",
  "vbscript://msgbox(1)",
  "file:///etc/passwd",
  "blob://uuid",
  "about://blank",
  "custom://payload",
];

const ALLOWED: Array<[string, string]> = [
  ["https://example.com/a?b=1", "https://example.com/a?b=1"],
  ["http://example.com", "http://example.com"],
  ["https://example.com/page#intro", "https://example.com/page#intro"],
  ["mailto:a@example.com", "mailto:a@example.com"],
  ["tel:+15551234567", "tel:+15551234567"],
];

function makeApp() {
  const openFile = vi.fn();
  const resolveMarkdownLink = vi.fn(() => null);
  const app = {
    metadata: { resolveMarkdownLink, resolveSubpath: vi.fn(() => null) },
    workspace: { openFile, requestReveal: vi.fn(), splitActivePane: vi.fn() },
  } as unknown as EditorCommandsApp;
  return { app, openFile, resolveMarkdownLink };
}

function makeView(href: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    state: EditorState.create({ doc: `[x](${href})`, selection: { anchor: 2 } }),
    parent,
  });
}

describe("issue #411 — follow-link external URL scheme allowlist", () => {
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  });

  afterEach(() => {
    openSpy.mockRestore();
    document.body.innerHTML = "";
  });

  it.each(BLOCKED)("does not open blocked external target: %s", (href) => {
    const { app, openFile, resolveMarkdownLink } = makeApp();
    const view = makeView(href);
    expect(followLinkAtCursor(app, view, "note.md", "current")).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(resolveMarkdownLink).not.toHaveBeenCalled();
    view.destroy();
  });

  it("does not open a same-document anchor (#section) in an external tab", () => {
    const { app, openFile, resolveMarkdownLink } = makeApp();
    const view = makeView("#section");
    followLinkAtCursor(app, view, "note.md", "current");
    expect(openSpy).not.toHaveBeenCalled();
    // Same-document anchors stay in the app: the internal resolver is consulted
    // instead of handing the fragment to window.open.
    expect(resolveMarkdownLink).toHaveBeenCalledWith("", "note.md");
    expect(openFile).not.toHaveBeenCalled();
    view.destroy();
  });

  it.each(ALLOWED)("opens allowed external target: %s", (href, expected) => {
    const { app } = makeApp();
    const view = makeView(href);
    expect(followLinkAtCursor(app, view, "note.md", "current")).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(expected, "_blank", "noopener");
    view.destroy();
  });

  it.each<FollowMode>(["current", "tab", "split"])(
    "applies the allowlist in follow mode %s",
    (mode) => {
      const { app } = makeApp();
      const blocked = makeView("javascript://alert(1)");
      expect(followLinkAtCursor(app, blocked, "note.md", mode)).toBe(true);
      expect(openSpy).not.toHaveBeenCalled();
      blocked.destroy();

      const allowed = makeView("https://example.com");
      expect(followLinkAtCursor(app, allowed, "note.md", mode)).toBe(true);
      expect(openSpy).toHaveBeenCalledWith("https://example.com", "_blank", "noopener");
      allowed.destroy();
    },
  );
});
