/**
 * Issue #651 — AsciiDoc block state cache uses bounded line checkpoints
 * instead of retaining whole-document prefix strings.
 */
import { describe, expect, it } from "vitest";
import { adocBlockStateAt, adocBlockStateCacheSize } from "../src/features/editor/asciiDocAssists";
import { initialAdocBlockState, scanAsciiDocLine } from "../src/features/editor/asciidocLanguage";

function fullScanState(doc: string, offset: number) {
  const targetLine = doc.slice(0, offset).split("\n").length;
  let state = initialAdocBlockState();
  const lines = doc.split("\n");
  for (let i = 0; i < targetLine - 1; i++) state = scanAsciiDocLine(lines[i], state).state;
  return state;
}

describe("adocBlockStateAt bounded checkpoint cache (#651)", () => {
  it("returns the same state as a full scan across fences and delimiters", () => {
    const doc = [
      "= Title",
      "",
      "Regular paragraph.",
      "----",
      "verbatim line",
      "----",
      "after verbatim",
      "****",
      "sidebar",
      "****",
      "tail",
    ].join("\n");
    for (let offset = 0; offset <= doc.length; offset += 3) {
      expect(adocBlockStateAt(doc, offset)).toEqual(fullScanState(doc, offset));
    }
  });

  it("keeps checkpoint count bounded while moving the cursor through a 1 MB document", () => {
    const paragraph = "Some AsciiDoc paragraph line with ordinary text.\n";
    const doc = paragraph.repeat(22_000); // ~1 MB
    for (let line = 1; line <= 20_000; line += 200) {
      const offset = line * paragraph.length + 5;
      adocBlockStateAt(doc, offset);
    }
    expect(adocBlockStateCacheSize()).toBeLessThanOrEqual(64);
  });

  it("does not mix states between different documents", () => {
    const plain = "a\nb\nc\n";
    const fenced = "a\n----\nb\nc\n";
    const offset = plain.indexOf("c");
    expect(adocBlockStateAt(plain, offset)).toEqual(fullScanState(plain, offset));
    expect(adocBlockStateAt(fenced, fenced.indexOf("c"))).toEqual(
      fullScanState(fenced, fenced.indexOf("c")),
    );
    expect(adocBlockStateAt(plain, offset)).toEqual(fullScanState(plain, offset));
  });
});
