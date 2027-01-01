// @vitest-environment jsdom
/**
 * Issue #381 — vault-wide task panel (Markdown `- [ ]` + AsciiDoc `%interactive`).
 *
 * Covers:
 *  - unified task parsing / grouping / single-line toggle planning;
 *  - write-back through DocumentManager's open buffer + source-line validation;
 *  - `task:` / `task-todo:` / `task-done:` search operators on both formats;
 *  - command registration, right-panel registry and TasksPanel rendering/toggle.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { resolveRightPanel } from "@app/rightPanelRegistry";
import { CommandRegistry } from "@core/commands";
import { DocumentManager } from "@core/documents";
import { EventBus } from "@core/events";
import { evaluateSearch, parseSearchQuery } from "@core/search";
import type { SearchInput } from "@core/search";
import { Store } from "@core/store";
import { Vault } from "@core/vault";
import {
  collectVaultTasks,
  groupVaultTasks,
  parseVaultTasks,
  planVaultTaskToggle,
} from "@core/vaultTasks";
import { registerTaskCommands } from "@features/tasks/taskCommands";
import { TasksPanel } from "@features/tasks/TasksPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function searchInput(path: string, content: string): SearchInput {
  return {
    path,
    fileName: path.split("/").pop() ?? path,
    basename: (path.split("/").pop() ?? path).replace(/\.[^.]+$/, ""),
    content,
    tags: [],
  };
}

function matches(query: string, input: SearchInput): boolean {
  const parsed = parseSearchQuery(query);
  expect(parsed.error).toBeNull();
  expect(parsed.expr).not.toBeNull();
  return evaluateSearch(parsed.expr!, input).matched;
}

describe("parseVaultTasks (#381)", () => {
  it("extracts Markdown checkboxes with 0-based line numbers and source text", () => {
    const content = ["- [ ] first", "  * [/] in progress", "- [x] done", "plain text"].join("\n");
    expect(parseVaultTasks("Notes/a.md", content)).toEqual([
      {
        id: "Notes/a.md:0",
        path: "Notes/a.md",
        folder: "Notes",
        line: 0,
        format: "markdown",
        checked: false,
        text: "first",
        sourceText: "- [ ] first",
      },
      {
        id: "Notes/a.md:1",
        path: "Notes/a.md",
        folder: "Notes",
        line: 1,
        format: "markdown",
        checked: true,
        text: "in progress",
        sourceText: "  * [/] in progress",
      },
      {
        id: "Notes/a.md:2",
        path: "Notes/a.md",
        folder: "Notes",
        line: 2,
        format: "markdown",
        checked: true,
        text: "done",
        sourceText: "- [x] done",
      },
    ]);
  });

  it("extracts only interactive AsciiDoc checklist items, skipping plain lists and fences", () => {
    const content = [
      "[%interactive]",
      "* [ ] open adoc",
      "- [X] closed adoc",
      "prose ends the list",
      "* [ ] plain non-interactive",
      "----",
      "* [ ] inside code fence",
      "----",
    ].join("\n");
    expect(parseVaultTasks("Docs/b.adoc", content).map((t) => ({
      line: t.line,
      format: t.format,
      checked: t.checked,
      text: t.text,
      interactive: undefined,
    }))).toEqual([
      { line: 1, format: "adoc", checked: false, text: "open adoc", interactive: undefined },
      { line: 2, format: "adoc", checked: true, text: "closed adoc", interactive: undefined },
    ]);
    expect(parseVaultTasks("Docs/b.adoc", content)[0].id).toBe("Docs/b.adoc:1");
    expect(parseVaultTasks("Docs/b.adoc", content)[0].folder).toBe("Docs");
  });

  it("recognizes options=\"interactive\" AsciiDoc lists", () => {
    const content = ['[options="interactive"]', "- [ ] via options", "* [x] also"].join("\n");
    expect(parseVaultTasks("c.adoc", content).map((t) => t.checked)).toEqual([false, true]);
  });

  it("groups tasks by status then directory then file", () => {
    const tasks = [
      ...parseVaultTasks("b/two.md", "- [ ] B task\n- [x] B done"),
      ...parseVaultTasks("a/one.adoc", "[%interactive]\n* [ ] A task"),
      ...parseVaultTasks("root.md", "- [ ] root task"),
    ];
    const groups = groupVaultTasks(tasks);
    expect(groups.total).toBe(4);
    expect(groups.todo.total).toBe(3);
    expect(groups.done.total).toBe(1);
    expect(groups.todo.folders.map((f) => f.folder)).toEqual(["", "a", "b"]);
    expect(groups.todo.folders[0].files[0].path).toBe("root.md");
    expect(groups.todo.folders[1].files[0].format).toBe("adoc");
    expect(groups.done.folders[0].files[0].tasks[0].text).toBe("B done");
  });
});

describe("planVaultTaskToggle (#381)", () => {
  it("toggles a Markdown checkbox in place, preserving the rest of the line", () => {
    const source = "- [ ] keep me\n- [x] undo me\n- [/] custom";
    expect(planVaultTaskToggle("a.md", source, 0, "- [ ] keep me")).toEqual({
      from: 3,
      to: 4,
      insert: "x",
    });
    expect(planVaultTaskToggle("a.md", source, 1, "- [x] undo me")).toEqual({
      from: 3 + source.split("\n")[0].length + 1,
      to: 4 + source.split("\n")[0].length + 1,
      insert: " ",
    });
    const thirdLineStart = source.split("\n")[0].length + 1 + source.split("\n")[1].length + 1;
    expect(planVaultTaskToggle("a.md", source, 2, "- [/] custom")).toEqual({
      from: thirdLineStart + 3,
      to: thirdLineStart + 4,
      insert: " ",
    });
    // CRLF: expected line keeps its trailing CR, offset math stays line-local
    const crlf = "- [ ] keep me\r\n- [x] undo me";
    expect(planVaultTaskToggle("a.md", crlf, 0, "- [ ] keep me\r")).toEqual({
      from: 3,
      to: 4,
      insert: "x",
    });
  });

  it("toggles an interactive AsciiDoc checkbox and refuses non-interactive lines", () => {
    const source = "[%interactive]\n* [ ] open\n\n* [ ] plain";
    expect(planVaultTaskToggle("a.adoc", source, 1, "* [ ] open")).toEqual({
      from: 18,
      to: 19,
      insert: "x",
    });
    expect(planVaultTaskToggle("a.adoc", source, 4, "* [ ] plain")).toBeNull();
  });

  it("refuses stale source lines and non-task lines", () => {
    const source = "- [ ] actual";
    expect(planVaultTaskToggle("a.md", source, 0, "- [ ] stale")).toBeNull();
    expect(planVaultTaskToggle("a.md", "just prose", 0, "just prose")).toBeNull();
    expect(planVaultTaskToggle("a.md", source, 9, undefined)).toBeNull();
  });
});

describe("DocumentManager.applyVerifiedLineEdit (#381)", () => {
  it("uses the open (possibly dirty) buffer and rejects stale line snapshots", async () => {
    const files = new Map<string, string>([["Notes/a.md", "- [ ] disk\n- [x] done"]]);
    const checkedCalls: Array<{ path: string; content: string }> = [];
    const vault = {
      fileExists: (p: string) => files.has(p),
      read: async (p: string) => files.get(p) ?? "",
      readFresh: async (p: string) => files.get(p) ?? "",
      modify: async (p: string, c: string) => { files.set(p, c); },
      create: async (p: string, c: string) => { files.set(p, c); },
      uniquePath: () => "Notes/copy.md",
      stat: async (p: string) => files.has(p) ? { mtimeMs: 1000, size: files.get(p)!.length } : null,
      writeFileChecked: async (p: string, c: string) => {
        checkedCalls.push({ path: p, content: c });
        files.set(p, c);
        return { status: "ok", current: { mtimeMs: 2000, size: c.length, content: c } };
      },
    } as unknown as Vault;
    const manager = new DocumentManager(vault, new EventBus());
    const handle = await manager.acquire("Notes/a.md");
    // unsaved editor edit that has not reached disk yet
    handle.applyExternalEdits([{ from: 0, to: 10, insert: "- [ ] dirty" }]);
    expect(handle.getText()).toBe("- [ ] dirty\n- [x] done");

    const plan = (expected: string) => (source: string, line: number) => {
      const edit = planVaultTaskToggle("Notes/a.md", source, line, expected);
      return edit ? [edit] : null;
    };

    // stale snapshot must NOT be applied
    expect(await manager.applyVerifiedLineEdit("Notes/a.md", 0, "- [ ] disk", plan("- [ ] disk"))).toBe(false);
    expect(handle.getText()).toBe("- [ ] dirty\n- [x] done");

    // live buffer line toggles cleanly and flushes the live content (not stale disk)
    expect(await manager.applyVerifiedLineEdit("Notes/a.md", 0, "- [ ] dirty", plan("- [ ] dirty"))).toBe(true);
    expect(handle.getText()).toBe("- [x] dirty\n- [x] done");
    await manager.flushAll();
    expect(files.get("Notes/a.md")).toBe("- [x] dirty\n- [x] done");
    expect(checkedCalls.every((c) => c.content !== "- [ ] disk\n- [x] done")).toBe(true);
    handle.release();
  });

  it("collectVaultTasks prefers live open buffers over disk reads", async () => {
    const files = new Map<string, string>([["Notes/a.md", "- [ ] on disk"]]);
    const vault = {
      getIndexableFiles: () => [{ path: "Notes/a.md" }],
      read: async (p: string) => files.get(p) ?? "",
    } as unknown as Vault;
    const manager = new DocumentManager(
      { ...vault, fileExists: () => true, stat: async () => null } as unknown as Vault,
      new EventBus(),
    );
    const handle = await manager.acquire("Notes/a.md");
    handle.setText("- [x] in buffer");
    const tasks = await collectVaultTasks({ vault, documents: manager });
    expect(tasks.map((t) => ({ text: t.text, checked: t.checked }))).toEqual([
      { text: "in buffer", checked: true },
    ]);
    handle.release();
  });
});

describe("task search operators on both formats (#381)", () => {
  const adoc = [
    "[%interactive]",
    "* [ ] review adoc",
    "- [x] shipped adoc",
    "prose",
    "* [ ] non-interactive adoc",
    "----",
    "* [ ] fenced adoc",
    "----",
  ].join("\n");
  const md = ["- [ ] review md", "- [x] shipped md"].join("\n");

  it("task-todo: matches interactive unfinished AsciiDoc tasks and Markdown tasks", () => {
    const query = parseSearchQuery("task-todo:");
    expect(query.error).toBeNull();
    expect(matches("task-todo:", searchInput("Docs/a.adoc", adoc))).toBe(true);
    expect(matches("task-todo:review", searchInput("Docs/a.adoc", adoc))).toBe(true);
    expect(matches("task-todo:shipped", searchInput("Docs/a.adoc", adoc))).toBe(false);
    expect(matches("task-todo:non-interactive", searchInput("Docs/a.adoc", adoc))).toBe(false);
    expect(matches("task-todo:fenced", searchInput("Docs/a.adoc", adoc))).toBe(false);
    expect(matches("task-todo:", searchInput("Notes/a.md", md))).toBe(true);
    expect(matches("task-todo:review", searchInput("Notes/a.md", md))).toBe(true);
    expect(matches("task-todo:shipped", searchInput("Notes/a.md", md))).toBe(false);
  });

  it("task-done: and task: match both formats", () => {
    expect(matches("task-done:", searchInput("Docs/a.adoc", adoc))).toBe(true);
    expect(matches("task-done:shipped", searchInput("Docs/a.adoc", adoc))).toBe(true);
    expect(matches("task-done:review", searchInput("Docs/a.adoc", adoc))).toBe(false);
    expect(matches("task:", searchInput("Docs/a.adoc", adoc))).toBe(true);
    expect(matches("task:review", searchInput("Docs/a.adoc", adoc))).toBe(true);
    expect(matches("task-done:shipped", searchInput("Notes/a.md", md))).toBe(true);
  });
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
});

describe("vault tasks command + panel (#381)", () => {
  it("registers app:show-vault-tasks and keeps the tasks right panel", () => {
    const commands = new CommandRegistry();
    const setRightPanel = vi.fn();
    const disposers = registerTaskCommands({
      commands,
      workspace: { setRightPanel } as never,
    });
    const cmd = commands.list().find((c) => c.id === "app:show-vault-tasks");
    expect(cmd).toBeDefined();
    expect(typeof cmd?.name === "function" ? cmd.name() : cmd?.name).not.toBe("cmd.showVaultTasks");
    cmd?.callback();
    expect(setRightPanel).toHaveBeenCalledWith("tasks");
    expect(resolveRightPanel("tasks", [], () => false)).toBe("tasks");
    disposers.forEach((d) => d());
    expect(commands.list().find((c) => c.id === "app:show-vault-tasks")).toBeUndefined();
  });

  it("renders todo/done folder groups for both formats and writes back on checkbox click", async () => {
    const md = "- [ ] markdown task\n- [x] markdown done";
    const adoc = "[%interactive]\n* [ ] adoc task\n- [x] adoc done";
    const files = new Map<string, string>([["Notes/a.md", md], ["Docs/b.adoc", adoc]]);
    const applyVerifiedLineEdit = vi.fn(async () => true);
    const app = {
      vault: {
        tree: new Store({ kind: "folder", path: "", name: "", children: [] }),
        getIndexableFiles: () => [
          { path: "Notes/a.md" },
          { path: "Docs/b.adoc" },
        ],
        read: async (p: string) => files.get(p) ?? "",
      },
      metadata: { revision: new Store(0) },
      documents: {
        get: () => null,
        applyVerifiedLineEdit,
      },
      workspace: { openFile: vi.fn() },
      events: { on: () => () => {} },
    } as never;

    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: app }, createElement(TasksPanel)));
    });

    expect(host.textContent).toContain("markdown task");
    expect(host.textContent).toContain("adoc task");
    expect(host.textContent).toContain("markdown done");
    expect(host.textContent).toContain("adoc done");
    expect(host.textContent).toContain("Docs");
    expect(host.textContent).toContain("Notes");

    const boxes = Array.from(host.querySelectorAll<HTMLInputElement>('[data-testid="vault-task-checkbox"]'));
    expect(boxes).toHaveLength(4);
    const adocBox = boxes.find((b) => b.dataset.taskId === "Docs/b.adoc:1");
    expect(adocBox).toBeDefined();
    await act(async () => {
      adocBox!.click();
    });
    expect(applyVerifiedLineEdit).toHaveBeenCalledTimes(1);
    expect(applyVerifiedLineEdit.mock.calls[0][0]).toBe("Docs/b.adoc");
    expect(applyVerifiedLineEdit.mock.calls[0][1]).toBe(1);
    expect(applyVerifiedLineEdit.mock.calls[0][2]).toBe("* [ ] adoc task");
  });
});
