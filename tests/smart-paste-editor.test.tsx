// @vitest-environment jsdom
/**
 * Issue #394 — editor paste interception + preview-then-confirm flow.
 * Uses a real CM6 EditorView with only the smart-paste extension installed so
 * the assertions isolate the issue's own paste handler and dispatch discipline.
 */
import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPasteHtmlAsSyntax } from "@core/appearance";
import {
  applyHtmlPasteDraft,
  smartHtmlPaste,
  type HtmlPasteDraft,
} from "@features/editor/smartHtmlPaste";
import { HtmlPastePreviewModal } from "@features/editor/HtmlPastePreviewModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom lacks Range.getClientRects, which CodeMirror's measure path calls.
if (!Range.prototype.getClientRects) {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => [] as unknown as DOMRectList,
    configurable: true,
    writable: true,
  });
}

interface ClipboardStub {
  items: Array<{ kind: string; type: string }>;
  data: Record<string, string>;
  getData: (type: string) => string;
}

function clipboard(data: Record<string, string>, items: Array<{ kind: string; type: string }> = []): ClipboardStub {
  return { items, data, getData: (type) => data[type] ?? "" };
}

function pasteEvent(dt: ClipboardStub): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: dt });
  return event;
}

function makeView(text: string, path: string, enabled: boolean, onPreview: (d: HtmlPasteDraft) => void) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [smartHtmlPaste(() => enabled, () => path, onPreview)],
    }),
    parent: host,
  });
  return { view, host };
}

let root: Root | null = null;
let modalHost: HTMLDivElement | null = null;

beforeEach(() => {
  localStorage.clear();
  setPasteHtmlAsSyntax(false);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  modalHost?.remove();
  modalHost = null;
  for (const el of Array.from(document.body.children)) {
    if (el.tagName !== "SCRIPT") el.remove();
  }
});

describe("smartHtmlPaste interception (#394)", () => {
  it("does nothing when the setting is off", () => {
    const onPreview = vi.fn();
    const { view } = makeView("Hello", "note.adoc", false, onPreview);
    const event = pasteEvent(clipboard({ "text/html": "<p><strong>Bold</strong></p>" }));
    view.contentDOM.dispatchEvent(event);
    // CM's own paste handler calls preventDefault; non-interception is proven
    // by onPreview staying silent and the document remaining untouched.
    expect(onPreview).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("Hello");
    view.destroy();
  });

  it("does nothing for plain-text clipboard payloads", () => {
    const onPreview = vi.fn();
    const { view } = makeView("Hello", "note.md", true, onPreview);
    const event = pasteEvent(clipboard({ "text/plain": "world" }));
    view.contentDOM.dispatchEvent(event);
    // CM's own paste handler calls preventDefault; non-interception is proven
    // by onPreview staying silent and the document remaining untouched.
    expect(onPreview).not.toHaveBeenCalled();
    view.destroy();
  });

  it("leaves image paste to attachmentIngest", () => {
    const onPreview = vi.fn();
    const { view } = makeView("Hello", "note.md", true, onPreview);
    const event = pasteEvent(
      clipboard(
        { "text/html": "<p><strong>Bold</strong></p>", "text/plain": "Bold" },
        [{ kind: "file", type: "image/png" }],
      ),
    );
    view.contentDOM.dispatchEvent(event);
    // CM's own paste handler calls preventDefault; non-interception is proven
    // by onPreview staying silent and the document remaining untouched.
    expect(onPreview).not.toHaveBeenCalled();
    view.destroy();
  });

  it("opens a preview draft without modifying the document yet", () => {
    const onPreview = vi.fn();
    const { view } = makeView("Hello\n", "note.adoc", true, onPreview);
    const event = pasteEvent(clipboard({ "text/html": "<p><strong>Bold</strong></p>" }));
    view.contentDOM.dispatchEvent(event);
    expect(onPreview).toHaveBeenCalledTimes(1);
    const draft = onPreview.mock.calls[0]![0] as HtmlPasteDraft;
    expect(draft.view).toBe(view);
    expect(draft.from).toBe(view.state.selection.main.from);
    expect(draft.to).toBe(view.state.selection.main.to);
    expect(draft.format).toBe("adoc");
    expect(draft.syntax).toBe("*Bold*");
    expect(view.state.doc.toString()).toBe("Hello\n");
    view.destroy();
  });

  it("degrades to CM plain paste when HTML has no syntax markup", () => {
    const onPreview = vi.fn();
    const { view } = makeView("Hello", "note.md", true, onPreview);
    const event = pasteEvent(clipboard({ "text/html": "<p>plain words</p>" }));
    view.contentDOM.dispatchEvent(event);
    // CM's own paste handler calls preventDefault; non-interception is proven
    // by onPreview staying silent and the document remaining untouched.
    expect(onPreview).not.toHaveBeenCalled();
    view.destroy();
  });
});

describe("applyHtmlPasteDraft (#394)", () => {
  it("commits the previewed syntax in ONE undoable transaction", () => {
    const { view } = makeView("before ", "note.md", true, () => {});
    view.dispatch({ selection: { anchor: 7 } });
    const draft: HtmlPasteDraft = {
      view,
      from: 7,
      to: 7,
      syntax: "**bold**",
      format: "md",
      docAtStart: view.state.doc,
    };
    const specs: Array<{ userEvent?: string; changes?: unknown }> = [];
    const origDispatch = view.dispatch.bind(view);
    const spy = vi.spyOn(view, "dispatch").mockImplementation((...args) => {
      for (const arg of args) specs.push(arg as { userEvent?: string; changes?: unknown });
      origDispatch(...args);
    });
    applyHtmlPasteDraft(draft, draft.syntax);
    expect(view.state.doc.toString()).toBe("before **bold**");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(specs[0]!.userEvent).toBe("input.paste");
    expect(specs[0]!.changes).toBeDefined();
    view.destroy();
  });

  it("degrades to a pure insert at current head when the doc changed meanwhile", () => {
    const { view } = makeView("old", "note.md", true, () => {});
    const oldDoc = view.state.doc;
    view.dispatch({ changes: { from: 0, to: 3, insert: "much longer text" }, selection: { anchor: 16 } });
    const draft: HtmlPasteDraft = {
      view,
      from: 0,
      to: 3,
      syntax: "**new**",
      format: "md",
      docAtStart: oldDoc,
    };
    applyHtmlPasteDraft(draft, draft.syntax);
    expect(view.state.doc.toString()).toBe("much longer text**new**");
    view.destroy();
  });
});

describe("HtmlPastePreviewModal (#394)", () => {
  it("shows the converted syntax and confirms with the edited text", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    modalHost = document.createElement("div");
    document.body.appendChild(modalHost);
    root = createRoot(modalHost);
    act(() => {
      root!.render(
        createElement(HtmlPastePreviewModal, {
          syntax: "*Bold*",
          format: "adoc",
          onConfirm,
          onCancel,
        }),
      );
    });
    const textarea = modalHost.querySelector('[data-testid="smart-paste-preview"]') as HTMLTextAreaElement;
    expect(textarea.value).toBe("*Bold*");
    act(() => {
      // native setter so React's onChange observes the change
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "*Edited*");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      (modalHost!.querySelector('[data-testid="smart-paste-confirm"]') as HTMLButtonElement).click();
    });
    expect(onConfirm).toHaveBeenCalledWith("*Edited*");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels on Cancel and Escape without inserting", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    modalHost = document.createElement("div");
    document.body.appendChild(modalHost);
    root = createRoot(modalHost);
    act(() => {
      root!.render(
        createElement(HtmlPastePreviewModal, {
          syntax: "**Bold**",
          format: "md",
          onConfirm,
          onCancel,
        }),
      );
    });
    act(() => {
      (modalHost!.querySelector('[data-testid="smart-paste-cancel"]') as HTMLButtonElement).click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    act(() => {
      (modalHost!.querySelector('[data-testid="smart-paste-preview"]') as HTMLTextAreaElement)
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms on Mod+Enter", () => {
    const onConfirm = vi.fn();
    modalHost = document.createElement("div");
    document.body.appendChild(modalHost);
    root = createRoot(modalHost);
    act(() => {
      root!.render(
        createElement(HtmlPastePreviewModal, {
          syntax: "**Bold**",
          format: "md",
          onConfirm,
          onCancel: vi.fn(),
        }),
      );
    });
    act(() => {
      (modalHost!.querySelector('[data-testid="smart-paste-preview"]') as HTMLTextAreaElement)
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(onConfirm).toHaveBeenCalledWith("**Bold**");
  });
});
