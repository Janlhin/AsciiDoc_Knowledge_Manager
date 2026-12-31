// @vitest-environment jsdom
/**
 * R260 / #469: editorInfoField must not stay pinned to the old file path when
 * a view is reconfigured with a different editorPathFacet getter.
 */
import { describe, expect, it } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import { editorPathFacet } from "@core/editorContext";
import { editorFieldsExtension, editorInfoField } from "@compat/obsidian/editorFields";
import type { FileRegistry } from "@compat/obsidian/files";
import type { App } from "@compat/obsidian/plugin";

const registry = {
  getFile: (path: string) => ({ path }),
} as unknown as FileRegistry;
const app = {} as App;

function stateFor(path: string): EditorState {
  return EditorState.create({
    doc: "hello",
    extensions: [editorFieldsExtension(app, registry), editorPathFacet.of(() => path)],
  });
}

describe("editorInfoField — path facet reconfiguration", () => {
  it("rebuilds the file info when the path facet changes", () => {
    const before = stateFor("a.md");
    const infoBefore = before.field(editorInfoField);
    expect(infoBefore?.file?.path).toBe("a.md");

    const after = before.update({
      effects: StateEffect.reconfigure.of([
        editorFieldsExtension(app, registry),
        editorPathFacet.of(() => "b.md"),
      ]),
    }).state;
    const infoAfter = after.field(editorInfoField);
    expect(infoAfter?.file?.path).toBe("b.md");
    expect(infoAfter).not.toBe(infoBefore);
  });

  it("keeps the same info on ordinary document edits", () => {
    const before = stateFor("a.md");
    const infoBefore = before.field(editorInfoField);
    const after = before.update({ changes: { from: 0, insert: "!" } }).state;
    expect(after.field(editorInfoField)).toBe(infoBefore);
  });
});
