// @vitest-environment jsdom
/**
 * A7 regression: source-mode CodeMirror checkbox widgets for AsciiDoc lists.
 *
 * The widget slice is mounted directly (it registers only for `.adoc` in the
 * real editor stack). Coverage:
 *  - interactive lists render one checkbox widget per checklist line;
 *  - lists without `%interactive` render no widget;
 *  - a click dispatches a line-local toggle and round-trips back (undoable);
 *  - the pure toggle change plan is covered in adoc-checklist.test.ts.
 */
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { adocChecklistWidgetExtensions } from "@features/editor/adocChecklistWidget";

function mount(source: string): { view: EditorView; parent: HTMLElement } {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({ doc: source, extensions: [adocChecklistWidgetExtensions()] }),
    parent,
  });
  return { view, parent };
}

const CHECKBOX_SEL = 'input[data-testid="adoc-task-checkbox"]';

describe("adoc checklist source widget — rendering", () => {
  it("renders one checkbox per interactive checklist line", () => {
    const source = ["[%interactive]", "* [ ] first", "- [x] second"].join("\n");
    const { view, parent } = mount(source);
    const inputs = Array.from(parent.querySelectorAll(CHECKBOX_SEL));
    expect(inputs).toHaveLength(2);
    expect((inputs[0] as HTMLInputElement).checked).toBe(false);
    expect((inputs[1] as HTMLInputElement).checked).toBe(true);
    view.destroy();
    parent.remove();
  });

  it("renders no widget for a list without the %interactive option", () => {
    const source = ["* [ ] one", "- [x] two"].join("\n");
    const { view, parent } = mount(source);
    expect(parent.querySelectorAll(CHECKBOX_SEL)).toHaveLength(0);
    // Raw bracket text stays visible in the inert source.
    expect(view.state.doc.toString()).toBe(source);
    view.destroy();
    parent.remove();
  });

  it("renders widgets for nested items under an interactive parent", () => {
    const source = ["[%interactive]", "* [ ] top", "  - [x] nested"].join("\n");
    const { view, parent } = mount(source);
    expect(parent.querySelectorAll(CHECKBOX_SEL)).toHaveLength(2);
    view.destroy();
    parent.remove();
  });
});

describe("adoc checklist source widget — click toggle", () => {
  it("flips the open line to done on click, then back on a second click", () => {
    const source = ["[%interactive]", "* [ ] first", "- [x] second"].join("\n");
    const { view, parent } = mount(source);

    const first = () => parent.querySelector(CHECKBOX_SEL) as HTMLInputElement;
    expect(first().checked).toBe(false);

    first().click();
    expect(view.state.doc.toString()).toBe(
      ["[%interactive]", "* [x] first", "- [x] second"].join("\n"),
    );

    // Round-trip: the second click restores the open mark (undoable line-local change).
    first().click();
    expect(view.state.doc.toString()).toBe(source);

    view.destroy();
    parent.remove();
  });

  it("flips a done line back to open on click", () => {
    const source = ["[%interactive]", "- [x] done"].join("\n");
    const { view, parent } = mount(source);
    const box = parent.querySelector(CHECKBOX_SEL) as HTMLInputElement;
    expect(box.checked).toBe(true);
    box.click();
    expect(view.state.doc.toString()).toBe(["[%interactive]", "- [ ] done"].join("\n"));
    view.destroy();
    parent.remove();
  });
});
