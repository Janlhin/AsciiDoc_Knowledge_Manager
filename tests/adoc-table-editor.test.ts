// @vitest-environment jsdom
/**
 * Issue #393 — structured editing of flat AsciiDoc `|===` tables.
 *
 * v1 scope: reuse all 15 existing table commands for flat adoc tables; refuse
 * anything that can't be represented losslessly (`[options="header"]`, cell
 * specifiers `a|` / `2+|`, spans, multi-line cells, blank lines inside the
 * table, ragged rows) with a strict no-op. Alignment is carried by the
 * `[cols="..."]` attribute above `|===`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { history, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { CommandRegistry } from "@core/commands";
import {
  applyAdocTableOp,
  locateAdocCell,
  parseAdocTable,
  serializeAdocTable,
  type TableOp,
} from "../src/core/tableEditor";
import { findAdocTableRanges } from "../src/features/editor/liveTables";
import { registerTableCommands } from "../src/features/editor/tableCommands";

const FLAT = "|===\n| A | B\n| C | D\n|===";
const at = (text: string, needle: string) => text.indexOf(needle);

function lineStart(text: string, lineIndex: number): number {
  let off = 0;
  for (let i = 0; i < lineIndex; i++) off = text.indexOf("\n", off) + 1;
  return off;
}

describe("parseAdocTable / serializeAdocTable (issue #393)", () => {
  it("round-trips a flat |=== table", () => {
    const model = parseAdocTable(FLAT);
    expect(model).not.toBeNull();
    expect(model!.aligns).toEqual(["none", "none"]);
    expect(model!.rows).toEqual([
      ["A", "B"],
      ["C", "D"],
    ]);
    expect(serializeAdocTable(model!).text).toBe(FLAT);
  });

  it("unescapes and re-escapes literal pipes in cells", () => {
    const src = "|===\n| A \\| x | B\n|===";
    const model = parseAdocTable(src);
    expect(model?.rows).toEqual([["A | x", "B"]]);
    expect(serializeAdocTable(model!).text).toBe(src);
  });

  it("reads and writes column alignment from [cols]", () => {
    const src = '[cols="<,^,>"]\n|===\n| A | B | C\n|===';
    const model = parseAdocTable(src);
    expect(model?.aligns).toEqual(["left", "center", "right"]);
    expect(serializeAdocTable(model!).text).toBe(src);
  });

  it("pads short rows when [cols] declares more columns", () => {
    const src = '[cols="1,1,1"]\n|===\n| A | B\n|===';
    const model = parseAdocTable(src);
    expect(model?.rows).toEqual([["A", "B", ""]]);
    expect(serializeAdocTable(model!).text).toBe('[cols="1,1,1"]\n|===\n| A | B | \n|===');
  });

  it("preserves indentation and |==== delimiters", () => {
    const src = "  |====\n  | A | B\n  |====";
    const model = parseAdocTable(src);
    expect(model?.rows).toEqual([["A", "B"]]);
    expect(serializeAdocTable(model!).text).toBe(src);
  });

  it("refuses every non-flat / lossy construct with null", () => {
    const refused = [
      '[options="header"]\n|===\n| A | B\n| C | D\n|===',
      '[opts=header]\n|===\n| A | B\n|===',
      '[frame=none]\n|===\n| A | B\n|===',
      "|===\na| A | B\n|===",
      "|===\n| A | e|B\n|===",
      "|===\n2+| A | B\n|===",
      "|===\n| A | 2.2+| B\n|===",
      "|===\n| A\ncontinued\n|===",
      "|===\n| A | B\n\n| C | D\n|===",
      "|===\n| A | B | C\n| C | D\n|===",
      "|===\n| A | B\n",
      '[cols="3"]\n|===\n| A | B | C\n|===',
      '[cols="1,1"]\n|===\n| A | B | C\n|===',
      '[cols="2*<"]\n|===\n| A | B\n|===',
      "|===\nnot a cell\n|===",
    ];
    for (const src of refused) {
      expect(parseAdocTable(src), src).toBeNull();
      expect(applyAdocTableOp("insert-row-below", src, at(src, "A")), src).toBeNull();
    }
  });

  it("locates cells by offset", () => {
    expect(locateAdocCell(FLAT, at(FLAT, "A"))).toEqual({ col: 0, row: 0 });
    expect(locateAdocCell(FLAT, at(FLAT, "B"))).toEqual({ col: 1, row: 0 });
    expect(locateAdocCell(FLAT, at(FLAT, "C"))).toEqual({ col: 0, row: 1 });
    expect(locateAdocCell(FLAT, at(FLAT, "D"))).toEqual({ col: 1, row: 1 });
    expect(locateAdocCell(FLAT, 0)).toEqual({ col: 0, row: 0 }); // opening delimiter
  });
});

describe("applyAdocTableOp (issue #393 — all 15 commands)", () => {
  const cases: Array<{ op: TableOp; offset: number; text: string; caret: number }> = [
    {
      op: "insert-row-above",
      offset: at(FLAT, "C"),
      text: "|===\n| A | B\n|  | \n| C | D\n|===",
      caret: lineStart("|===\n| A | B\n|  | \n| C | D\n|===", 2) + 2,
    },
    {
      op: "insert-row-below",
      offset: at(FLAT, "A"),
      text: "|===\n| A | B\n|  | \n| C | D\n|===",
      caret: lineStart("|===\n| A | B\n|  | \n| C | D\n|===", 2) + 2,
    },
    {
      op: "insert-column-left",
      offset: at(FLAT, "A"),
      text: "|===\n|  | A | B\n|  | C | D\n|===",
      caret: lineStart("|===\n|  | A | B\n|  | C | D\n|===", 1) + 2,
    },
    {
      op: "insert-column-right",
      offset: at(FLAT, "A"),
      text: "|===\n| A |  | B\n| C |  | D\n|===",
      caret: lineStart("|===\n| A |  | B\n| C |  | D\n|===", 1) + 6,
    },
    {
      op: "delete-row",
      offset: at(FLAT, "A"),
      text: "|===\n| C | D\n|===",
      caret: lineStart("|===\n| C | D\n|===", 1) + 2,
    },
    {
      op: "delete-column",
      offset: at(FLAT, "B"),
      text: "|===\n| A\n| C\n|===",
      caret: lineStart("|===\n| A\n| C\n|===", 1) + 2,
    },
    {
      op: "copy-row",
      offset: at(FLAT, "C"),
      text: "|===\n| A | B\n| C | D\n| C | D\n|===",
      caret: lineStart("|===\n| A | B\n| C | D\n| C | D\n|===", 3) + 2,
    },
    {
      op: "copy-column",
      offset: at(FLAT, "A"),
      text: "|===\n| A | A | B\n| C | C | D\n|===",
      caret: lineStart("|===\n| A | A | B\n| C | C | D\n|===", 1) + 6,
    },
    {
      op: "move-row-up",
      offset: at(FLAT, "C"),
      text: "|===\n| C | D\n| A | B\n|===",
      caret: lineStart("|===\n| C | D\n| A | B\n|===", 1) + 2,
    },
    {
      op: "move-row-down",
      offset: at(FLAT, "A"),
      text: "|===\n| C | D\n| A | B\n|===",
      caret: lineStart("|===\n| C | D\n| A | B\n|===", 2) + 2,
    },
    {
      op: "move-column-left",
      offset: at(FLAT, "B"),
      text: "|===\n| B | A\n| D | C\n|===",
      caret: lineStart("|===\n| B | A\n| D | C\n|===", 1) + 2,
    },
    {
      op: "move-column-right",
      offset: at(FLAT, "A"),
      text: "|===\n| B | A\n| D | C\n|===",
      caret: lineStart("|===\n| B | A\n| D | C\n|===", 1) + 6,
    },
    {
      op: "align-left",
      offset: at(FLAT, "B"),
      text: '[cols=",<"]\n|===\n| A | B\n| C | D\n|===',
      caret: lineStart('[cols=",<"]\n|===\n| A | B\n| C | D\n|===', 2) + 6,
    },
    {
      op: "align-right",
      offset: at(FLAT, "A"),
      text: '[cols=">,"]\n|===\n| A | B\n| C | D\n|===',
      caret: lineStart('[cols=">,"]\n|===\n| A | B\n| C | D\n|===', 2) + 2,
    },
    {
      op: "align-center",
      offset: at(FLAT, "A"),
      text: '[cols="^,"]\n|===\n| A | B\n| C | D\n|===',
      caret: lineStart('[cols="^,"]\n|===\n| A | B\n| C | D\n|===', 2) + 2,
    },
  ];

  for (const c of cases) {
    it(`${c.op} transforms the table and places the caret`, () => {
      const result = applyAdocTableOp(c.op, FLAT, c.offset);
      expect(result?.text).toBe(c.text);
      expect(result?.cursorOffsetInTable).toBe(c.caret);
    });
  }

  it("keeps [cols] widths and alignments consistent across column ops", () => {
    const src = '[cols="1,<,>2"]\n|===\n| A | B | C\n| D | E | F\n|===';
    expect(applyAdocTableOp("insert-column-left", src, at(src, "A"))?.text).toBe(
      '[cols=",1,<,>2"]\n|===\n|  | A | B | C\n|  | D | E | F\n|===',
    );
    expect(applyAdocTableOp("copy-column", src, at(src, "A"))?.text).toBe(
      '[cols="1,1,<,>2"]\n|===\n| A | A | B | C\n| D | D | E | F\n|===',
    );
    expect(applyAdocTableOp("copy-column", src, at(src, "B"))?.text).toBe(
      '[cols="1,<,<,>2"]\n|===\n| A | B | B | C\n| D | E | E | F\n|===',
    );
    expect(applyAdocTableOp("delete-column", src, at(src, "A"))?.text).toBe(
      '[cols="<,>2"]\n|===\n| B | C\n| E | F\n|===',
    );
    expect(applyAdocTableOp("move-column-right", src, at(src, "A"))?.text).toBe(
      '[cols="<,1,>2"]\n|===\n| B | A | C\n| E | D | F\n|===',
    );
    expect(applyAdocTableOp("align-center", src, at(src, "A"))?.text).toBe(
      '[cols="^1,<,>2"]\n|===\n| A | B | C\n| D | E | F\n|===',
    );
  });

  it("does not emit [cols] for non-align ops when the source has none", () => {
    expect(applyAdocTableOp("insert-column-right", FLAT, at(FLAT, "A"))?.text).not.toContain("[cols");
  });

  it("no-ops at structural boundaries", () => {
    expect(applyAdocTableOp("delete-column", "|===\n| A\n|===", 7)).toBeNull();
    expect(applyAdocTableOp("move-row-up", FLAT, at(FLAT, "A"))).toBeNull();
    expect(applyAdocTableOp("move-row-down", FLAT, at(FLAT, "C"))).toBeNull();
    expect(applyAdocTableOp("move-column-left", FLAT, at(FLAT, "A"))).toBeNull();
    expect(applyAdocTableOp("move-column-right", FLAT, at(FLAT, "B"))).toBeNull();
    expect(applyAdocTableOp("copy-row", "|===\n|===", 3)).toBeNull();
  });

  it("inserts the first row into an empty table", () => {
    const empty = "|===\n|===";
    const result = applyAdocTableOp("insert-row-below", empty, 3);
    expect(result?.text).toBe("|===\n| \n|===");
    expect(result?.cursorOffsetInTable).toBe(7);
  });
});

describe("findAdocTableRanges (issue #393 — detection)", () => {
  const ranges = (doc: string) =>
    findAdocTableRanges(EditorState.create({ doc })).map((r) => doc.slice(r.from, r.to));

  it("finds table ranges including [cols] attributes", () => {
    const doc = "= Doc\n\n[cols=\"1,1\"]\n|===\n| A | B\n|===\n\nend\n";
    expect(ranges(doc)).toEqual(['[cols="1,1"]\n|===\n| A | B\n|===']);
  });

  it("ignores |=== inside verbatim fences and block comments", () => {
    const doc = "----\n|===\n| A | B\n|===\n----\n\n////\n|===\n| X | Y\n|===\n////\n";
    expect(ranges(doc)).toEqual([]);
  });

  it("finds multiple tables in one document", () => {
    const doc = "|===\n| A\n|===\n\ntext\n\n|===\n| B\n|===\n";
    expect(ranges(doc)).toEqual(["|===\n| A\n|===", "|===\n| B\n|==="]);
  });
});

describe("registerTableCommands on adoc documents (issue #393 — CM6 integration)", () => {
  const views: EditorView[] = [];

  afterEach(() => {
    for (const v of views.splice(0)) v.destroy();
  });

  function harness(doc: string, path: string) {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [history(), ...(path.endsWith(".adoc") ? [] : [markdown({ base: markdownLanguage })])],
      }),
      parent,
    });
    views.push(view);
    const commands = new CommandRegistry();
    registerTableCommands(
      {
        commands,
      } as Parameters<typeof registerTableCommands>[0],
      () => ({ path, view }),
    );
    return { view, commands, parent };
  }

  it("reuses the command palette ids in a single undoable transaction", () => {
    const doc = "= Doc\n\n|===\n| A | B\n| C | D\n|===\n\nend\n";
    const { view, commands } = harness(doc, "notes/table.adoc");
    view.dispatch({ selection: { anchor: at(doc, "C") } });
    const transactions = vi.fn();
    view.dispatch = ((spec: Parameters<EditorView["dispatch"]>[0]) => {
      transactions(spec);
      EditorView.prototype.dispatch.call(view, spec);
    }) as EditorView["dispatch"];

    expect(commands.execute("editor:table-insert-row-below")).toBe(true);
    expect(transactions).toHaveBeenCalledTimes(1);
    const expected = "= Doc\n\n|===\n| A | B\n| C | D\n|  | \n|===\n\nend\n";
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("|  | ");

    undo(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("no-ops without dispatching on [options=\"header\"] tables", () => {
    const doc = '[options="header"]\n|===\n| A | B\n| C | D\n|===';
    const { view, commands } = harness(doc, "notes/table.adoc");
    view.dispatch({ selection: { anchor: at(doc, "C") } });
    const dispatch = vi.spyOn(view, "dispatch");
    commands.execute("editor:table-insert-row-below");
    expect(dispatch).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("keeps GFM pipe tables working unchanged", () => {
    const doc = "| A | B |\n| --- | --- |\n| C | D |";
    const { view, commands } = harness(doc, "notes/table.md");
    view.dispatch({ selection: { anchor: at(doc, "C") } });
    expect(commands.execute("editor:table-insert-row-below")).toBe(true);
    expect(view.state.doc.toString()).toBe("| A | B |\n| --- | --- |\n| C | D |\n|  |  |");
  });

  it("does not treat |=== as a table in .md files", () => {
    const doc = "|===\n| A | B\n|===";
    const { view, commands } = harness(doc, "notes/table.md");
    view.dispatch({ selection: { anchor: at(doc, "A") } });
    commands.execute("editor:table-delete-row");
    expect(view.state.doc.toString()).toBe(doc);
  });
});
