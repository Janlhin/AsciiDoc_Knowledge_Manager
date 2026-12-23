import { foldEffect, codeFolding, foldable } from "@codemirror/language";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { foldInfoFromState, foldRangesFromInfo } from "@core/foldStore";
import { adocFoldService, markdownFoldService } from "@features/editor/folding";

describe.each(["md", "adoc"])("persisted %s folds", (format) => {
  const heading = format === "md" ? "# Report" : "= Report";
  const extensions = format === "md" ? [markdown(), markdownFoldService(true)] : [adocFoldService(true)];
  const stateFor = (doc: string) => EditorState.create({ doc, extensions: [codeFolding(), extensions] });
  const original = stateFor(heading + "\n\nFirst\n\nLast");
  const range = foldable(original, 0, heading.length)!;
  const saved = foldInfoFromState(original.update({ effects: foldEffect.of(range) }).state);

  it("restores a valid fold after reopening", () => {
    expect(foldRangesFromInfo(stateFor(original.doc.toString()), saved)).toEqual([range]);
  });

  it("does not hide the body when a shorter file replaces a folded note", () => {
    expect(foldRangesFromInfo(stateFor("Report\n\nNew body"), saved)).toEqual([]);
  });

  it("rejects a non-heading even when the line count is unchanged", () => {
    expect(foldRangesFromInfo(stateFor("Report\n\nFirst\n\nLast"), saved)).toEqual([]);
  });

  it("does not fold across a new sibling section", () => {
    const changed = stateFor(heading + "\nFirst\n\n" + heading + "\nLast");
    expect(foldRangesFromInfo(changed, saved)).toEqual([]);
  });
});
