// @vitest-environment jsdom
/**
 * Issue #395 — block-level move / copy / select for paragraphs, list items and
 * AsciiDoc delimited blocks.
 *
 * Block ranges are asserted on exact document slices (so `----` / `====` /
 * `[source]` / `|===` boundaries are byte-exact), and commands are asserted on
 * single-transaction undo + relative cursor/selection preservation.
 */
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { history, redo, undo } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { CommandRegistry, getCommandName } from "@core/commands";
import { editorPathFacet } from "@core/editorContext";
import { registerEditorCommands, type EditorCommandsApp } from "@features/editor/editorCommands";
import { asciiDocLanguageSupport } from "@features/editor/asciidocLanguage";
import {
  findAllBlockRanges,
  findBlockRange,
  moveBlockDown,
  moveBlockUp,
  copyBlock,
  selectBlock,
} from "@features/editor/editorBlockCommands";

const views: EditorView[] = [];

function makeView(doc: string, path: string, anchor = 0, head = anchor): EditorView {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const language = path.endsWith(".adoc") ? asciiDocLanguageSupport() : markdown({ base: markdownLanguage });
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.single(anchor, head),
      extensions: [editorPathFacet.of(() => path), language, history()],
    }),
    parent: host,
  });
  views.push(view);
  return view;
}

/** Offset of the Nth occurrence of a needle (1-based `nth`). */
function at(doc: string, needle: string, nth = 1): number {
  let pos = -1;
  for (let i = 0; i < nth; i++) pos = doc.indexOf(needle, pos + 1);
  if (pos < 0) throw new Error(`needle not found: ${needle}`);
  return pos;
}

function blockAt(view: EditorView, pos: number): string {
  const r = findBlockRange(view.state, pos);
  return r ? view.state.doc.sliceString(r.from, r.to) : "";
}

afterEach(() => {
  while (views.length) views.pop()?.destroy();
});

describe("findBlockRange — AsciiDoc delimited blocks and attribute lines", () => {
  it("treats [source,ts] + ---- … ---- (including blank lines inside) as one block", () => {
    const doc = [
      "= Title",
      "",
      "[source,ts]",
      "----",
      "const a = 1;",
      "",
      "const b = 2;",
      "----",
      "",
      "Trailing paragraph.",
    ].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "const b"));
    expect(blockAt(view, view.state.selection.main.head)).toBe(
      ["[source,ts]", "----", "const a = 1;", "", "const b = 2;", "----"].join("\n"),
    );
    // cursor on the attribute line resolves to the SAME block
    expect(blockAt(view, at(doc, "[source,ts]"))).toBe(blockAt(view, at(doc, "const b")));
    expect(blockAt(view, at(doc, "----", 2))).toBe(blockAt(view, at(doc, "const b")));
    expect(findBlockRange(view.state, at(doc, "= Title"))).not.toBeNull();
    expect(findBlockRange(view.state, at(doc, "Trailing paragraph."))).not.toBeNull();
  });

  it("keeps ==== compound blocks whole even with blank lines and = lines inside", () => {
    const doc = [
      "[#ex]",
      "====",
      "Example body",
      "",
      "= not a heading inside compound",
      "",
      "====",
      "",
      "After.",
    ].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "not a heading"));
    expect(blockAt(view, view.state.selection.main.head)).toBe(
      ["[#ex]", "====", "Example body", "", "= not a heading inside compound", "", "===="].join("\n"),
    );
  });

  it("keeps //// comment blocks and .... literal blocks whole", () => {
    const doc = ["////", "hidden", "", "more hidden", "////", "", "....", "literal", "", "...."].join("\n");
    const view = makeView(doc, "note.adoc");
    expect(blockAt(view, at(doc, "more hidden"))).toBe(["////", "hidden", "", "more hidden", "////"].join("\n"));
    expect(blockAt(view, at(doc, "literal"))).toBe(["....", "literal", "", "...."].join("\n"));
  });

  it("keeps |=== table blocks with [cols=...] attribute lines as one block", () => {
    const doc = ["[cols=\"2,1\"]", "|===", "| a | b", "", "| c | d", "|===", "", "End."].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "| c | d"));
    expect(blockAt(view, view.state.selection.main.head)).toBe(
      ["[cols=\"2,1\"]", "|===", "| a | b", "", "| c | d", "|==="].join("\n"),
    );
    expect(blockAt(view, at(doc, "[cols="))).toBe(blockAt(view, at(doc, "| c | d")));
  });

  it("recognizes headings, list items (with continuation lines), and paragraphs", () => {
    const doc = [
      "== Section",
      "",
      "- first item",
      "  continued text",
      "- second item",
      "",
      "Para line one",
      "Para line two",
    ].join("\n");
    const view = makeView(doc, "note.adoc");
    expect(blockAt(view, at(doc, "== Section"))).toBe("== Section");
    expect(blockAt(view, at(doc, "first item"))).toBe("- first item\n  continued text");
    expect(blockAt(view, at(doc, "second item"))).toBe("- second item");
    expect(blockAt(view, at(doc, "Para line two"))).toBe("Para line one\nPara line two");
    expect(findBlockRange(view.state, at(doc, "Para line one") - 1)).toBeNull(); // blank gap
  });

  it("does not split a delimited block on blank lines when enumerating all blocks", () => {
    const doc = ["A", "", "----", "x", "", "y", "----", "", "B"].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "A"));
    expect(findAllBlockRanges(view.state).map((r) => view.state.doc.sliceString(r.from, r.to))).toEqual([
      "A",
      ["----", "x", "", "y", "----"].join("\n"),
      "B",
    ]);
  });
});

describe("findBlockRange — Markdown syntax-tree blocks", () => {
  it("covers a fenced code block with an internal blank line as one block", () => {
    const doc = ["intro", "", "```ts", "const x = 1;", "", "const y = 2;", "```", "", "outro"].join("\n");
    const view = makeView(doc, "note.md", at(doc, "const y"));
    expect(blockAt(view, view.state.selection.main.head)).toBe(
      ["```ts", "const x = 1;", "", "const y = 2;", "```"].join("\n"),
    );
    expect(blockAt(view, at(doc, "outro"))).toBe("outro");
  });

  it("never returns a block inside YAML frontmatter", () => {
    const doc = ["---", "title: a", "---", "", "Body"].join("\n");
    const view = makeView(doc, "note.md", at(doc, "title"));
    expect(findBlockRange(view.state, view.state.selection.main.head)).toBeNull();
    expect(blockAt(view, at(doc, "Body"))).toBe("Body");
  });
});

describe("block commands — single transaction, selection preservation", () => {
  it("moveBlockUp swaps adjacent adoc blocks atomically and keeps cursor offset", () => {
    const doc = ["[source,ts]", "----", "code", "----", "", "Alpha", "Beta", "", "Last."].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "Beta"));
    const before = view.state.doc.toString();
    const cursorRel = view.state.selection.main.head - findBlockRange(view.state)!.from;
    const changed = moveBlockUp(view);
    expect(changed).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["Alpha", "Beta", "", "[source,ts]", "----", "code", "----", "", "Last."].join("\n"),
    );
    const moved = findBlockRange(view.state)!;
    expect(view.state.selection.main.head - moved.from).toBe(cursorRel);
    expect(view.state.doc.sliceString(moved.from, moved.to)).toBe("Alpha\nBeta");
    // single undo restores the entire document
    undo(view);
    expect(view.state.doc.toString()).toBe(before);
  });

  it("moveBlockDown swaps a paragraph with the following delimited block without truncating it", () => {
    const doc = ["Alpha", "", "----", "one", "", "two", "----", "", "Tail"].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "Alpha") + 2);
    expect(moveBlockDown(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["----", "one", "", "two", "----", "", "Alpha", "", "Tail"].join("\n"),
    );
    expect(view.state.selection.main.head).toBe(at(view.state.doc.toString(), "Alpha") + 2);
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("moveBlockDown keeps a non-empty selection inside the moved block", () => {
    const doc = ["First", "", "Second line", "Second", "", "Third"].join("\n");
    const selStart = at(doc, "Second line") + 2;
    const selEnd = at(doc, "Second", 2) + 3;
    const view = makeView(doc, "note.adoc", selStart, selEnd);
    const selected = doc.slice(selStart, selEnd);
    expect(moveBlockDown(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["First", "", "Third", "", "Second line", "Second"].join("\n"),
    );
    expect(view.state.doc.sliceString(view.state.selection.main.from, view.state.selection.main.to)).toBe(selected);
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("copyBlock duplicates the current block below with selection preserved and one-step undo", () => {
    const doc = ["[source,ts]", "----", "code", "----", "", "After"].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "code") + 2);
    const selBefore = view.state.selection.main;
    expect(copyBlock(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["[source,ts]", "----", "code", "----", "", "[source,ts]", "----", "code", "----", "", "After"].join("\n"),
    );
    expect(view.state.selection.main).toEqual(selBefore);
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("copyBlock on a last block without trailing newline keeps the separator", () => {
    const doc = ["A", "", "----", "code", "----"].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "code"));
    expect(copyBlock(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["A", "", "----", "code", "----", "", "----", "code", "----"].join("\n"),
    );
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("selectBlock selects the exact block without changing the document", () => {
    const doc = ["A", "", "----", "x", "", "y", "----", "", "B"].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "y"));
    expect(selectBlock(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.doc.sliceString(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      ["----", "x", "", "y", "----"].join("\n"),
    );
    expect(selectBlock(view)).toBe(false); // already selected → no-op
  });

  it("no-ops at document edges and in blank gaps", () => {
    const doc = ["First", "", "Second"].join("\n");
    const view = makeView(doc, "note.adoc", at(doc, "First"));
    expect(moveBlockUp(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);
    view.dispatch({ selection: EditorSelection.cursor(at(doc, "Second")) });
    expect(moveBlockDown(view)).toBe(false);
    view.dispatch({ selection: EditorSelection.cursor(at(doc, "Second") - 1) }); // blank line
    expect(moveBlockUp(view)).toBe(false);
    expect(copyBlock(view)).toBe(false);
    expect(selectBlock(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("works on Markdown paragraphs and list items too", () => {
    const doc = ["- item one", "- item two", "", "Paragraph A", "Paragraph A2"].join("\n");
    const view = makeView(doc, "note.md", at(doc, "Paragraph A2"));
    expect(moveBlockUp(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(
      ["Paragraph A", "Paragraph A2", "", "- item one", "- item two"].join("\n"),
    );
    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
    redo(view);
    expect(view.state.doc.toString()).toBe(["Paragraph A", "Paragraph A2", "", "- item one", "- item two"].join("\n"));
  });
});

describe("block command registration", () => {
  const IDS = [
    "editor:move-block-up",
    "editor:move-block-down",
    "editor:copy-block",
    "editor:select-block",
  ] as const;

  it("registers all four commands with resolvable names, active-file gate and no hotkey conflicts", () => {
    const commands = new CommandRegistry();
    const view = makeView("A\n\nB\n", "note.adoc");
    const app = {
      commands,
      documents: { getActiveView: () => null },
      workspace: { getActiveFile: () => null },
      vault: {},
      metadata: {},
      events: { on: () => () => {} },
    } as unknown as EditorCommandsApp;
    const disposers = registerEditorCommands(app);
    const byId = new Map(commands.list().map((c) => [c.id, c]));
    for (const id of IDS) {
      const cmd = byId.get(id);
      expect(cmd).toBeDefined();
      expect(getCommandName(cmd!)).not.toBe(id);
      expect(cmd!.hotkey).toBeUndefined(); // no default key → no collision with line motion
      expect(cmd!.available?.()).toBe(false);
    }
    // No hotkey conflicts across the whole editor command set.
    for (const cmd of commands.list()) {
      if (!cmd.hotkey) continue;
      expect(commands.findHotkeyConflicts(cmd.hotkey, cmd.id), cmd.id).toEqual([]);
    }
    // Flip to an active editor view → commands become available and execute.
    (app.documents as { getActiveView: () => unknown }).getActiveView = () => ({ path: "note.adoc", view });
    (app.workspace as { getActiveFile: () => string | null }).getActiveFile = () => "note.adoc";
    for (const id of IDS) expect(byId.get(id)?.available?.()).toBe(true);
    commands.execute("editor:select-block");
    expect(view.state.doc.sliceString(view.state.selection.main.from, view.state.selection.main.to)).toBe("A");
    for (const dispose of disposers) dispose();
  });
});
