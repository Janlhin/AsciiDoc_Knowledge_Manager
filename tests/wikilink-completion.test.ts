// @vitest-environment jsdom
/**
 * #451: wikilink completion selection must land before an already-existing `]]`.
 *
 * `applyLink` omits the closing `]]` when one is already at `to`, so the cursor
 * must advance by `closing.length` (0) rather than a hardcoded 2 — otherwise
 * typing `#Heading` or `|alias` after picking a completion writes outside the link.
 */
import { CompletionContext, type Completion, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import type { GeodeApp } from "@app/AppContext";
import type { FileNode } from "@core/types";
import { wikilinkCompletionSource } from "../src/features/editor/cmExtensions";

const note = (basename: string): FileNode => ({
  kind: "file",
  path: `${basename}.md`,
  name: `${basename}.md`,
  basename,
  extension: "md",
});

function makeApp(): GeodeApp {
  const files = [note("foo"), note("bar")];
  return {
    metadata: {
      getMetadata: (path: string) =>
        path === "foo.md" ? { headings: [{ level: 1, text: "Heading", from: 0 }] } : undefined,
      resolveLink: (ref: string) => (files.some((f) => f.basename === ref) ? `${ref}.md` : null),
      resolveAttachment: () => null,
      getAliasMap: () => new Map(),
    },
    vault: {
      getFiles: () => files,
      getIndexableFiles: () => files,
      fileExists: () => false,
    },
  } as unknown as GeodeApp;
}

function withView(doc: string, pos: number): EditorView {
  const host = document.createElement("div");
  document.body.appendChild(host);
  return new EditorView({ state: EditorState.create({ doc, selection: { anchor: pos } }), parent: host });
}

/** Run the completion source for the cursor at `pos` and apply the named option. */
function applyOption(view: EditorView, pos: number, label: string): void {
  const ctx = new CompletionContext(view.state, pos, true, view);
  const result = wikilinkCompletionSource(makeApp(), () => "current.md")(ctx) as CompletionResult | null;
  expect(result).not.toBeNull();
  const option = result!.options.find((o) => o.label === label) as Completion | undefined;
  expect(option?.apply).toBeTypeOf("function");
  (option!.apply as (view: EditorView, c: Completion, from: number, to: number) => void)(
    view,
    option!,
    result!.from,
    pos,
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("wikilink completion cursor placement", () => {
  it("keeps the cursor before an existing ]] after picking a note", () => {
    const view = withView("[[foo]]", 5); // cursor between "foo" and "]]"
    try {
      applyOption(view, 5, "bar");
      expect(view.state.doc.toString()).toBe("[[bar]]");
      expect(view.state.selection.main.anchor).toBe(5);

      view.dispatch({ changes: { from: 5, insert: "|alias" }, selection: { anchor: 11 } });
      expect(view.state.doc.toString()).toBe("[[bar|alias]]");
    } finally {
      view.destroy();
    }
  });

  it("keeps the cursor before an existing ]] after picking a heading", () => {
    const view = withView("[[foo#He]]", 8); // cursor between "He" and "]]"
    try {
      applyOption(view, 8, "Heading");
      expect(view.state.doc.toString()).toBe("[[foo#Heading]]");
      expect(view.state.selection.main.anchor).toBe(13);
    } finally {
      view.destroy();
    }
  });

  it("still inserts ]] and places the cursor after it when no closing ]] exists", () => {
    const view = withView("[[foo", 5);
    try {
      applyOption(view, 5, "bar");
      expect(view.state.doc.toString()).toBe("[[bar]]");
      expect(view.state.selection.main.anchor).toBe(7);
    } finally {
      view.destroy();
    }
  });
});
