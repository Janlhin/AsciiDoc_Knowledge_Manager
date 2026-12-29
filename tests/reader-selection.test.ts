// @vitest-environment jsdom
/**
 * Reading-view selection extraction (issue #204). The same block selector and
 * normalization drive full-document and selection-based queues, so selection
 * playback must produce the exact prose slices of the corresponding blocks.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  READ_SELECTION_EVENT,
  extractReadingBlocks,
  extractSelectionBlocks,
  requestReadSelection,
} from "@core/tts/readerSelection";

let fixture: HTMLDivElement | null = null;

function mount(html: string): HTMLDivElement {
  fixture = document.createElement("div");
  fixture.innerHTML = html;
  document.body.appendChild(fixture);
  return fixture;
}

function select(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
): Selection {
  const selection = document.getSelection()!;
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

function clearSelection(): void {
  document.getSelection()?.removeAllRanges();
}

afterEach(() => {
  clearSelection();
  fixture?.remove();
  fixture = null;
});

describe("extractSelectionBlocks", () => {
  it("returns nothing for a missing, collapsed or outside selection", () => {
    const root = mount("<p>First</p><p>Second</p>");
    expect(extractSelectionBlocks(root, null)).toEqual([]);
    expect(extractSelectionBlocks(null, document.getSelection())).toEqual([]);

    const text = root.querySelector("p")!.firstChild!;
    expect(extractSelectionBlocks(root, select(text, 2, text, 2))).toEqual([]);

    const outside = document.createElement("p");
    outside.textContent = "Outside";
    document.body.appendChild(outside);
    try {
      expect(
        extractSelectionBlocks(root, select(outside.firstChild!, 0, outside.firstChild!, 7)),
      ).toEqual([]);
    } finally {
      outside.remove();
    }
  });

  it("extracts a partial selection inside a single block", () => {
    const root = mount("<p>Alpha <b>beta</b> gamma</p><p>Second</p>");
    const bold = root.querySelector("b")!.firstChild!;
    const selection = select(bold, 1, bold, 4);
    expect(extractSelectionBlocks(root, selection)).toEqual(["eta"]);
  });

  it("extracts a cross-block selection in DOM order, matching full-document prose", () => {
    const root = mount(
      "<h1>标题</h1><p>Alpha <b>beta</b> gamma</p><p>Second paragraph</p><p>Third</p>",
    );
    const all = extractReadingBlocks(root);
    expect(all).toEqual(["标题", "Alpha beta gamma", "Second paragraph", "Third"]);

    const bold = root.querySelector("b")!.firstChild!;
    const second = root.querySelectorAll("p")[1].firstChild!;
    const selection = select(bold, 1, second, 6);
    expect(extractSelectionBlocks(root, selection)).toEqual(["eta gamma", "Second"]);
  });

  it("skips code and metadata blocks inside the selection", () => {
    const root = mount(
      '<p>Before</p><pre><code>hidden code</code></pre><p>After</p><span class="tag-pill">#tag</span>',
    );
    const before = root.querySelector("p")!.firstChild!;
    const after = root.querySelectorAll("p")[1].firstChild!;
    const selection = select(before, 0, after, 4);
    expect(extractSelectionBlocks(root, selection)).toEqual(["Before", "Afte"]);
  });

  it("normalizes whitespace the same way as whole-block reading", () => {
    const root = mount("<p>One\n  two   three</p>");
    const text = root.querySelector("p")!.firstChild!;
    expect(extractSelectionBlocks(root, select(text, 0, text, text.textContent!.length))).toEqual(
      extractReadingBlocks(root),
    );
  });
});

describe("requestReadSelection", () => {
  it("dispatches the selection read request with captured blocks", () => {
    const root = mount("<p>Hello</p>");
    const listener = vi.fn();
    root.addEventListener(READ_SELECTION_EVENT, listener);
    requestReadSelection(root, ["Hello"]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0][0] as CustomEvent<string[]>).detail).toEqual(["Hello"]);
  });
});
