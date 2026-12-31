/**
 * Issue #381 — `task*` search operators must recognize AsciiDoc `%interactive`
 * checklist lines alongside Markdown `- [ ]` tasks.
 */
import { describe, expect, it } from "vitest";
import { evaluateSearch, parseSearchQuery } from "@core/search";
import type { SearchInput } from "@core/search";

function input(path: string, content: string): SearchInput {
  return {
    path,
    fileName: path.split("/").pop() ?? path,
    basename: (path.split("/").pop() ?? path).replace(/\.[^.]+$/, ""),
    content,
    tags: [],
  };
}

function matches(query: string, doc: SearchInput): boolean {
  const parsed = parseSearchQuery(query);
  expect(parsed.error).toBeNull();
  expect(parsed.expr).not.toBeNull();
  return evaluateSearch(parsed.expr!, doc).matched;
}

const ADOC = [
  "[%interactive]",
  "* [ ] review adoc",
  "- [x] shipped adoc",
  "prose",
  "* [ ] non-interactive adoc",
  "----",
  "* [ ] fenced adoc",
  "----",
].join("\n");

const MD = ["- [ ] review md", "- [x] shipped md"].join("\n");

describe("task-todo:/task-done:/task: on AsciiDoc and Markdown (#381)", () => {
  it("task-todo: hits interactive open AsciiDoc items and Markdown items only", () => {
    const adoc = input("Docs/a.adoc", ADOC);
    const md = input("Notes/a.md", MD);
    expect(matches("task-todo:", adoc)).toBe(true);
    expect(matches("task-todo:review", adoc)).toBe(true);
    expect(matches("task-todo:shipped", adoc)).toBe(false);
    expect(matches("task-todo:non-interactive", adoc)).toBe(false);
    expect(matches("task-todo:fenced", adoc)).toBe(false);
    expect(matches("task-todo:", md)).toBe(true);
    expect(matches("task-todo:review", md)).toBe(true);
    expect(matches("task-todo:shipped", md)).toBe(false);
  });

  it("task-done: and task: hit both formats", () => {
    const adoc = input("Docs/a.adoc", ADOC);
    const md = input("Notes/a.md", MD);
    expect(matches("task-done:", adoc)).toBe(true);
    expect(matches("task-done:shipped", adoc)).toBe(true);
    expect(matches("task-done:review", adoc)).toBe(false);
    expect(matches("task:", adoc)).toBe(true);
    expect(matches("task:review", adoc)).toBe(true);
    expect(matches("task-done:shipped", md)).toBe(true);
  });
});
