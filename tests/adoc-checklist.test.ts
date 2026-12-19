// @vitest-environment jsdom
/**
 * A7 regression: AsciiDoc checklist scanner + line toggle + reading-view DOM
 * hydration.
 *
 * Pure scan/toggle assertions are line-based (no CM view, no real Asciidoctor);
 * the hydration pass is fed a hand-built DOM so the data-line mapping, checked
 * state and non-task preservation are verifiable without rendering the vault.
 *
 * Gating (A7 follow-up): a list only becomes clickable when its block carries
 * `%interactive` (or `options="interactive"`). Scanner items without the option
 * are still recognized for mapping, but `interactive: false` and neither the
 * reading view nor the source-mode widget renders a checkbox for them.
 */
import { describe, expect, it } from "vitest";
import {
  hydrateAdocChecklists,
  lineDeclaresInteractive,
  parseAdocChecklist,
  planAdocChecklistToggle,
  toggleAdocChecklistLine,
} from "@core/adocChecklist";

describe("parseAdocChecklist — recognition", () => {
  it("recognizes all bullet markers and both checked casings behind %interactive", () => {
    const source = [
      "[%interactive]",
      "* [ ] open star",
      "- [x] done dash",
      ". [X] capital dot",
      "+ [*] star-marked plus",
    ].join("\n");
    const items = parseAdocChecklist(source);
    expect(items.map((i) => ({ line: i.line, marker: i.marker, checked: i.checked, text: i.text, interactive: i.interactive })))
      .toEqual([
        { line: 1, marker: "*", checked: false, text: "open star", interactive: true },
        { line: 2, marker: "-", checked: true, text: "done dash", interactive: true },
        { line: 3, marker: ".", checked: true, text: "capital dot", interactive: true },
        { line: 4, marker: "+", checked: true, text: "star-marked plus", interactive: true },
      ]);
  });

  it("preserves leading indent and nested levels inside an interactive list", () => {
    const source = ["[%interactive]", "* [ ] top", "  - [x] nested one", "    . [ ] nested two"].join("\n");
    const items = parseAdocChecklist(source);
    expect(items[0].indent).toBe("");
    expect(items[1].indent).toBe("  ");
    expect(items[2].indent).toBe("    ");
    expect(items[1].checked).toBe(true);
    expect(items.every((i) => i.interactive)).toBe(true);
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
      "[%interactive]",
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
    expect(items.map((i) => i.line)).toEqual([1, 15]);
    expect(items.every((i) => i.interactive)).toBe(true);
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
      interactive: false,
    }]);
  });
});

describe("parseAdocChecklist — %interactive gate", () => {
  it("accepts the bare %interactive option token", () => {
    const source = ["[%interactive]", "* [ ] one", "- [x] two"].join("\n");
    expect(parseAdocChecklist(source).every((i) => i.interactive)).toBe(true);
  });

  it('accepts options="interactive" quoted', () => {
    const source = ['[options="interactive"]', "* [ ] one"].join("\n");
    expect(parseAdocChecklist(source)[0].interactive).toBe(true);
  });

  it("accepts options=interactive bare", () => {
    const source = ["[options=interactive]", "* [ ] one"].join("\n");
    expect(parseAdocChecklist(source)[0].interactive).toBe(true);
  });

  it("accepts interactive mixed with other comma-separated options", () => {
    const source = ['[options="header,interactive"]', "* [ ] one"].join("\n");
    expect(parseAdocChecklist(source)[0].interactive).toBe(true);
  });

  it("leaves a list inert when no attribute is declared", () => {
    const source = ["* [ ] one", "- [x] two"].join("\n");
    const items = parseAdocChecklist(source);
    expect(items.map((i) => i.interactive)).toEqual([false, false]);
  });

  it("gates the list on the attribute line directly above it", () => {
    const source = ["[%interactive]", "* [ ] one"].join("\n");
    expect(parseAdocChecklist(source)[0].interactive).toBe(true);
  });

  it("tolerates one blank line between the attribute and the list", () => {
    const source = ["[%interactive]", "", "* [ ] one"].join("\n");
    expect(parseAdocChecklist(source)[0].interactive).toBe(true);
  });

  it("propagates the gate to nested list items", () => {
    const source = ["[%interactive]", "* [ ] top", "  - [x] nested"].join("\n");
    expect(parseAdocChecklist(source).map((i) => i.interactive)).toEqual([true, true]);
  });

  it("does not leak the attribute onto a later list after prose", () => {
    const source = [
      "[%interactive]",
      "* [ ] first list item",
      "",
      "A paragraph in between.",
      "",
      "* [ ] second list item",
    ].join("\n");
    const items = parseAdocChecklist(source);
    expect(items.map((i) => ({ line: i.line, interactive: i.interactive }))).toEqual([
      { line: 1, interactive: true },
      { line: 5, interactive: false },
    ]);
  });

  it("lineDeclaresInteractive recognizes the supported spellings only", () => {
    expect(lineDeclaresInteractive("[%interactive]")).toBe(true);
    expect(lineDeclaresInteractive('[options="interactive"]')).toBe(true);
    expect(lineDeclaresInteractive("[options=interactive]")).toBe(true);
    expect(lineDeclaresInteractive('[options="header,interactive"]')).toBe(true);
    expect(lineDeclaresInteractive("[%verbatim]")).toBe(false);
    expect(lineDeclaresInteractive('[options="header"]')).toBe(false);
    expect(lineDeclaresInteractive("* [ ] not an attribute")).toBe(false);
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

describe("planAdocChecklistToggle — line-local transaction change", () => {
  it("builds a single-character change for open → done", () => {
    const source = "* [ ] write tests";
    const plan = planAdocChecklistToggle(source, 0);
    expect(plan).toEqual({ from: 3, to: 4, insert: "x" });
    expect(source.slice(0, plan!.from) + plan!.insert + source.slice(plan!.to)).toBe("* [x] write tests");
  });

  it("builds a single-character change for done → open", () => {
    const source = "  - [x] done already";
    const plan = planAdocChecklistToggle(source, 0);
    expect(plan).toEqual({ from: 5, to: 6, insert: " " });
  });

  it("returns null for out-of-range and non-task lines", () => {
    expect(planAdocChecklistToggle("* [ ] one", -1)).toBeNull();
    expect(planAdocChecklistToggle("* [ ] one", 1)).toBeNull();
    expect(planAdocChecklistToggle("plain prose", 0)).toBeNull();
    expect(planAdocChecklistToggle("* no checkbox", 0)).toBeNull();
  });

  it("keeps the CR outside the replaced span on CRLF", () => {
    const source = "* [ ] one\r\n- [x] two\r\n";
    const plan = planAdocChecklistToggle(source, 0);
    expect(plan).toEqual({ from: 3, to: 4, insert: "x" });
    const next = source.slice(0, plan!.from) + plan!.insert + source.slice(plan!.to);
    expect(next).toBe("* [x] one\r\n- [x] two\r\n");
  });
});

describe("hydrateAdocChecklists — reading-view DOM pass", () => {
  it("prepends checkboxes with source line numbers, in source order", () => {
    const host = document.createElement("div");
    host.innerHTML =
      "<ul><li>[ ] first task</li><li>plain item</li><li>[x] second task</li></ul>";
    const items = parseAdocChecklist("[%interactive]\n* [ ] first task\n- [x] second task");
    hydrateAdocChecklists(host, items);

    const inputs = Array.from(host.querySelectorAll("input.task-checkbox"));
    expect(inputs.map((i) => i.dataset.line)).toEqual(["1", "2"]);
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

  it("does not hydrate items that lack the %interactive option", () => {
    const host = document.createElement("div");
    host.innerHTML = "<ul><li>[ ] look ma</li><li>[x] second</li></ul>";
    hydrateAdocChecklists(host, parseAdocChecklist("* [ ] look ma\n- [x] second"));
    expect(host.querySelector("input.task-checkbox")).toBeNull();
    // Prefix text stays intact on an inert list.
    expect(host.querySelectorAll("li")[0].textContent).toBe("[ ] look ma");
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
    const bulk = "[%interactive]\n" + Array.from({ length: 1000 }, (_, i) => `* [ ] item ${i}`).join("\n");
    // Warm-up: the first call pays parser/closure cold-start, and wall time on a
    // loaded shared CI runner jitters a lot (a 10.38ms single-run once exceeded a
    // 10ms cap). Then time several fresh runs and keep the minimum, so a one-off
    // scheduler hiccup can't flip the test.
    parseAdocChecklist(bulk);
    let items: ReturnType<typeof parseAdocChecklist> = [];
    let best = Infinity;
    for (let run = 0; run < 5; run += 1) {
      const t0 = performance.now();
      items = parseAdocChecklist(bulk);
      best = Math.min(best, performance.now() - t0);
    }
    expect(items).toHaveLength(1000);
    // Threshold basis: observed CI peak ~10.4ms; 25ms keeps ~2.4× headroom against
    // scheduling noise, while still catching a genuine >2× parser regression.
    expect(best).toBeLessThan(25);
  });
});
