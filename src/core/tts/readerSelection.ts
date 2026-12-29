/**
 * Reading-view prose extraction for the read-aloud bar.
 *
 * Both full-document playback and selection-based playback use the same block
 * selector, skip rules and whitespace normalization, so a selection produces
 * the exact same reading queue as the corresponding block(s) of the document.
 * DOM-free helpers are unit-tested directly with jsdom ranges; the synthesizer
 * itself lives in `readerTts.ts`.
 */

/** Block-level elements that carry readable prose in the rendered reading view. */
export const BLOCK_SELECTOR =
  "h1,h2,h3,h4,h5,h6,p,li,blockquote,td,th,figcaption,.callout-title";

/** Controls, code, metadata panels and embedded cards are not read aloud. */
export const SKIP_SELECTOR =
  "pre, code, .properties-panel, .embedded-backlinks, .geode-embed-note, .geode-embed, .tag-pill, .geode-heading-folded";

/** Event dispatched on the preview content element when the reading-view
 *  context menu asks to read the current selection aloud. */
export const READ_SELECTION_EVENT = "adkm:reader-tts-read-selection";

export function requestReadSelection(root: HTMLElement | null, blocks?: string[]): void {
  if (root === null) return;
  root.dispatchEvent(new CustomEvent<string[] | undefined>(READ_SELECTION_EVENT, { detail: blocks }));
}

function normalizeProse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function proseBlock(node: Node, root: HTMLElement): Element | null {
  const block = node.parentElement?.closest(BLOCK_SELECTOR);
  if (!block || block === root || !root.contains(block) || block.closest(SKIP_SELECTOR)) {
    return null;
  }
  return block;
}

/** Read each text node once. A parent can resume after a nested list, so
 *  collect consecutive runs in DOM order rather than one string per element. */
export function extractReadingBlocks(root: HTMLElement | null): string[] {
  if (root === null) return [];
  const blocks: string[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let owner: Element | null = null;
  let text = "";
  function flush() {
    const prose = normalizeProse(text);
    if (prose !== "") blocks.push(prose);
    text = "";
  }
  while (walker.nextNode() !== null) {
    const node = walker.currentNode;
    const block = proseBlock(node, root);
    if (block === null) continue;
    if (block !== owner) {
      flush();
      owner = block;
    }
    text += node.textContent ?? "";
  }
  flush();
  return blocks;
}

/** Extract the selected prose as a queue of blocks in DOM order, supporting
 *  ranges that span multiple blocks/paragraphs. Collapsed selections,
 *  selections outside `root` and skipped (code/metadata) blocks yield nothing. */
export function extractSelectionBlocks(
  root: HTMLElement | null,
  selection: Selection | null,
): string[] {
  if (root === null || selection === null || selection.rangeCount === 0) return [];
  const range = selection.getRangeAt(0);
  if (range.collapsed) return [];
  if (range.commonAncestorContainer !== root && !root.contains(range.commonAncestorContainer)) {
    return [];
  }

  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodeRange = doc.createRange();
  const blocks: string[] = [];
  let owner: Element | null = null;
  let text = "";
  function flush() {
    const prose = normalizeProse(text);
    if (prose !== "") blocks.push(prose);
    text = "";
  }
  while (walker.nextNode() !== null) {
    const node = walker.currentNode;
    const content = node.textContent ?? "";
    if (content === "") continue;
    nodeRange.selectNodeContents(node);
    // Text node must end after the range start and start before the range end.
    // Per DOM spec START_TO_END compares this.end with source.start, and
    // END_TO_START compares this.start with source.end.
    if (nodeRange.compareBoundaryPoints(Range.START_TO_END, range) <= 0) continue;
    if (nodeRange.compareBoundaryPoints(Range.END_TO_START, range) >= 0) break;
    const block = proseBlock(node, root);
    if (block === null) continue;
    let start = 0;
    let end = content.length;
    if (node === range.startContainer) start = Math.max(0, Math.min(end, range.startOffset));
    if (node === range.endContainer) end = Math.max(start, Math.min(end, range.endOffset));
    const piece = content.slice(start, end);
    if (piece === "") continue;
    if (block !== owner) {
      flush();
      owner = block;
    }
    text += piece;
  }
  flush();
  return blocks;
}
