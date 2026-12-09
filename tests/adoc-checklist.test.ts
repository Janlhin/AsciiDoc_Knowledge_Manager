// @vitest-environment jsdom
/**
 * A7 regression: AsciiDoc checklist scanner + line toggle + reading-view DOM
 * hydration.
 *
 * Pure scan/toggle assertions are line-based (no CM view, no real Asciidoctor);
 * the hydration pass is fed a hand-built DOM so the data-line mapping, checked
 * state and non-task preservation are verifiable without rendering the vault.
 */
import { describe, expect, it } from "vitest";
import {
  hydrateAdocChecklists,
  parseAdocChecklist,
  toggleAdocChecklistLine,
} from "@core/adocChecklist";

describe("parseAdocChecklist — recognition", () => {
  it("recognizes all bullet markers and both checked casings", () => {
    const source = [
      "* [ ] open star",
      "- [x] done dash",
      ". [X] capital dot",
      "+ [*] star-marked plus",
    ].join("\n");
    const items = parseAdocChecklist(source);
    expect(items.map((i) => ({ line: i.line, marker: i.marker, checked: i.checked, text: i.text })))
      .toEqual([
        { line: 0, marker: "*", checked: false, text: "open star" },
        { line: 1, marker: "-", checked: true, text: "done dash" },
        { line: 2, marker: ".", checked: true, text: "capital dot" },
        { line: 3, marker: "+", checked: true, text: "star-marked plus" },
      ]);
  });

  it("preserves leading indent and nested levels", () => {
    const source = ["* [ ] top", "  - [x] nested one", "    . [ ] nested two"].join("\n");
    const items = parseAdocChecklist(source);
    expect(items[0].indent).toBe("");
    expect(items[1].indent).toBe("  ");
    expect(items[2].indent).toBe("    ");
    expect(items[1].checked).toBe(true);
  });

  it("ignores plain bracket text that is not a list marker", () => {
    const source = [
      "Just a note with [ ] brackets in prose.",
      "[x] this starts at column zero but has no list marker",
      "* plain list item without a checkbox",
      "1. [ ] ordered list is out of scope for this scanner",
    ].join("\n");
    expect(parseAdocChecklist(source)).toEqual([]);
  });

  it("skips lines inside code, example, passthrough fences and comments", () => {
    const source = [
      "* [ ] visible task",
      "----",
      "* [ ] hidden inside code fence",
      "----",
      "....",
      "- [x] hidden inside example block",
      "....",
      "++++",
      ". [ ] hidden inside passthrough block",
      "++++",
      "////",
      "+ [ ] hidden inside block comment",
      "////",
      "// [ ] line comment is not a task",
      "* [ ] second visible task",
    ].join("\n");
    const items = parseAdocChecklist(source);
    expect(items.map((i) => i.line)).toEqual([0, 14]);
  });

  it("degrades to an empty array on empty / unclosed-fence input", () => {
    expect(parseAdocChecklist("")).toEqual([]);
    const unclosed = "* [ ] a\n----\n* [ ] still inside the open fence";
    expect(parseAdocChecklist(unclosed)).toEqual([{
      line: 0,
      indent: "",
      marker: "*",
      checked: false,
      text: "a",
    }]);
  });
});

describe("toggleAdocChecklistLine — line rewrite", () => {
  it("flips open → done and done → open, preserving indent/marker/label", () => {
    const open = "* [ ] write tests #t1";
    expect(toggleAdocChecklistLine(open, 0)).toBe("* [x] write tests #t1");

    const done = "  - [x] done already";
    expect(toggleAdocChecklistLine(done, 0)).toBe("  - [ ] done already");

    const capital = ". [X] capital X";
    expect(toggleAdocChecklistLine(capital, 0)).toBe(". [ ] capital X");

    const star = "+ [*] starred";
    expect(toggleAdocChecklistLine(star, 0)).toBe("+ [ ] starred");
  });

  it("returns null for out-of-range lines and non-task lines", () => {
    const source = "* [ ] one\n- [x] two";
    expect(toggleAdocChecklistLine(source, -1)).toBeNull();
    expect(toggleAdocChecklistLine(source, 2)).toBeNull();
    expect(toggleAdocChecklistLine("plain prose", 0)).toBeNull();
    expect(toggleAdocChecklistLine("* no checkbox", 0)).toBeNull();
  });

  it("keeps surrounding lines untouched and survives CRLF", () => {
    const source = ["* [ ] first", "- [x] second", "* [ ] third"].join("\n");
    const next = toggleAdocChecklistLine(source, 1);
    expect(next).toBe(["* [ ] first", "- [ ] second", "* [ ] third"].join("\n"));

    const crlf = "* [ ] one\r\n- [x] two\r\n";
    const flipped = toggleAdocChecklistLine(crlf, 0);
    expect(flipped).toBe("* [x] one\r\n- [x] two\r\n");
  });

  it("round-toggles repeatedly without drifting", () => {
    let source = "* [ ] task";
    source = toggleAdocChecklistLine(source, 0)!;
    expect(source).toBe("* [x] task");
    source = toggleAdocChecklistLine(source, 0)!;
    expect(source).toBe("* [ ] task");
  });
});

describe("hydrateAdocChecklists — reading-view DOM pass", () => {
  it("prepends checkboxes with source line numbers, in source order", () => {
    const host = document.createElement("div");
    host.innerHTML =
      "<ul><li>[ ] first task</li><li>plain item</li><li>[x] second task</li></ul>";
    const items = parseAdocChecklist("* [ ] first task\n- [x] second task");
    hydrateAdocChecklists(host, items);

    const inputs = Array.from(host.querySelectorAll("input.task-checkbox"));
    expect(inputs.map((i) => i.dataset.line)).toEqual(["0", "1"]);
    expect(inputs[0].checked).toBe(false);
    expect(inputs[1].checked).toBe(true);

    const li = host.querySelectorAll("li");
    expect(li[0].classList.contains("task-list-item")).toBe(true);
    expect(li[1].textContent).toBe("plain item");
    expect(li[1].classList.contains("task-list-item")).toBe(false);
    expect(li[2].classList.contains("is-checked")).toBe(true);
    // The bracket prefix is stripped; the label remains.
    expect(li[0].textContent).toBe("first task");
  });

  it("leaves an already-rendered Markdown checkbox input alone", () => {
    const host = document.createElement("div");
    host.innerHTML =
      '<ul><li class="task-list-item"><input type="checkbox" class="task-checkbox" data-line="7" checked>old</li></ul>';
    hydrateAdocChecklists(host, parseAdocChecklist("* [ ] x"));
    const input = host.querySelector("input.task-checkbox")!;
    expect(input.dataset.line).toBe("7");
    expect(host.querySelectorAll("input.task-checkbox").length).toBe(1);
  });

  it("does nothing when there are no scanner items", () => {
    const host = document.createElement("div");
    host.innerHTML = "<ul><li>[ ] look ma</li></ul>";
    hydrateAdocChecklists(host, []);
    expect(host.querySelector("input.task-checkbox")).toBeNull();
    expect(host.querySelector("li")!.textContent).toBe("[ ] look ma");
  });
});

describe("parseAdocChecklist — scale", () => {
  it("parses 1000 checklist items quickly", () => {
    const bulk = Array.from({ length: 1000 }, (_, i) => `* [ ] item ${i}`).join("\n");
    const t0 = performance.now();
    const items = parseAdocChecklist(bulk);
    const elapsed = performance.now() - t0;
    expect(items).toHaveLength(1000);
    expect(elapsed).toBeLessThan(10);
  });
});
