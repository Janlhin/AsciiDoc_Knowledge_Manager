/**
 * Issue #381 — vault-wide task extraction and single-line toggle planning.
 *
 * One task model for both formats so the task panel and `task*` search operators
 * agree on what a task is:
 *  - Markdown: `<indent><list-marker> [<state>] …` (same shape as `TASK_LINE_RE`);
 *  - AsciiDoc: `%interactive` / `options="interactive"` checklists, and ONLY
 *    `interactive: true` items (plain `[ ]` lists stay inert text).
 *
 * Pure: no writes here. Write-back goes through `DocumentManager` open buffers
 * with a source-line check (see `applyVerifiedLineEdit`), so toggling a task
 * never overwrites unsaved editor content.
 */
import { parseAdocChecklist, planAdocChecklistToggle } from "./adocChecklist";
import { isExcluded } from "./excludedFiles";
import { formatOfPath } from "./parsers/indexable";
import { TASK_LINE_RE } from "./search/search";

export type VaultTaskFormat = "markdown" | "adoc";

/** One task item located in a vault file by 0-based source line. */
export interface VaultTask {
  /** Stable key: `${path}:${line}`. */
  id: string;
  /** Vault-relative path with forward slashes. */
  path: string;
  /** Parent folder ("" for vault root). */
  folder: string;
  /** 0-based line number in the source file. */
  line: number;
  format: VaultTaskFormat;
  /** True when the checkbox is marked done. */
  checked: boolean;
  /** Label after the checkbox marker (trimmed). */
  text: string;
  /** Exact source line at scan time — used for line-number validation on write-back. */
  sourceText: string;
}

export interface TaskFileGroup {
  path: string;
  format: VaultTaskFormat;
  tasks: VaultTask[];
}

export interface TaskFolderGroup {
  folder: string;
  files: TaskFileGroup[];
}

export interface TaskStatusGroup {
  key: "todo" | "done";
  total: number;
  folders: TaskFolderGroup[];
}

export interface VaultTaskGroups {
  todo: TaskStatusGroup;
  done: TaskStatusGroup;
  total: number;
}

/** Single-character transaction edit, identical in shape to `AdocChecklistToggle`. */
export interface VaultTaskToggleEdit {
  from: number;
  to: number;
  insert: string;
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(0, slash) : "";
}

/**
 * Extract tasks from one file's source text. `path` selects the format via
 * `formatOfPath` — never "non-adoc ⇒ Markdown" by guesswork.
 */
export function parseVaultTasks(path: string, content: string): VaultTask[] {
  const lines = content.split("\n");
  const folder = folderOf(path);
  const out: VaultTask[] = [];
  const push = (line: number, checked: boolean, text: string, format: VaultTaskFormat) => {
    out.push({
      id: `${path}:${line}`,
      path,
      folder,
      line,
      format,
      checked,
      text,
      sourceText: lines[line],
    });
  };

  if (formatOfPath(path) === "adoc") {
    for (const item of parseAdocChecklist(content)) {
      if (item.interactive) push(item.line, item.checked, item.text, "adoc");
    }
    return out.sort((a, b) => a.line - b.line);
  }
  if (formatOfPath(path) !== "md") return out;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    const m = TASK_LINE_RE.exec(raw);
    if (!m) continue;
    push(i, m[1] !== " ", raw.slice(m[0].length).trim(), "markdown");
  }
  return out;
}

/** Group tasks by status (todo → done), then directory, then file, then line. */
export function groupVaultTasks(tasks: readonly VaultTask[]): VaultTaskGroups {
  const buckets: Record<"todo" | "done", Map<string, Map<string, VaultTask[]>>> = {
    todo: new Map(),
    done: new Map(),
  };
  for (const task of tasks) {
    const byFile = buckets[task.checked ? "done" : "todo"];
    let byPath = byFile.get(task.folder);
    if (!byPath) {
      byPath = new Map();
      byFile.set(task.folder, byPath);
    }
    const list = byPath.get(task.path) ?? [];
    list.push(task);
    byPath.set(task.path, list);
  }
  const build = (key: "todo" | "done"): TaskStatusGroup => {
    const folders: TaskFolderGroup[] = [];
    let total = 0;
    for (const [folder, byPath] of [...buckets[key].entries()].sort(([a], [b]) =>
      a === "" ? -1 : b === "" ? 1 : a.localeCompare(b),
    )) {
      const files: TaskFileGroup[] = [];
      for (const [path, list] of [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        list.sort((a, b) => a.line - b.line);
        total += list.length;
        files.push({ path, format: list[0].format, tasks: list });
      }
      folders.push({ folder, files });
    }
    return { key, total, folders };
  };
  const todo = build("todo");
  const done = build("done");
  return { todo, done, total: todo.total + done.total };
}

/**
 * Build the single-character toggle edit for the checkbox on `line`.
 *
 * Refuses when `expectedSourceText` (if given) does not match the live line,
 * when the line is not a task, or when an AsciiDoc line is not `%interactive`.
 * Markdown: `[ ]` (open) ↔ any other single-char mark (done), matching `task*`
 * search semantics.
 */
export function planVaultTaskToggle(
  path: string,
  source: string,
  line: number,
  expectedSourceText?: string,
): VaultTaskToggleEdit | null {
  const lines = source.split("\n");
  if (line < 0 || line >= lines.length) return null;
  const raw = lines[line];
  if (expectedSourceText !== undefined && raw !== expectedSourceText) return null;
  const current = raw.endsWith("\r") ? raw.slice(0, -1) : raw;

  if (formatOfPath(path) === "adoc") {
    if (!parseAdocChecklist(source).some((i) => i.line === line && i.interactive)) return null;
    return planAdocChecklistToggle(source, line);
  }
  if (formatOfPath(path) !== "md") return null;

  const m = TASK_LINE_RE.exec(current);
  if (!m) return null;
  let lineStart = 0;
  for (let i = 0; i < line; i++) lineStart += lines[i].length + 1;
  const markOffset = lineStart + m[0].length - 2;
  return { from: markOffset, to: markOffset + 1, insert: m[1] === " " ? "x" : " " };
}

/** Minimal read surface needed to collect tasks from a vault. */
export interface VaultTaskSource {
  vault: {
    getIndexableFiles(): ReadonlyArray<{ path: string }>;
    read(path: string): Promise<string>;
  };
  documents: {
    get(path: string): { getText(): string } | null;
  };
}

/**
 * Scan every indexable, non-excluded file, preferring the live open-buffer text
 * over disk so the panel agrees with unsaved editor state.
 */
export async function collectVaultTasks(app: VaultTaskSource): Promise<VaultTask[]> {
  const out: VaultTask[] = [];
  for (const f of app.vault.getIndexableFiles()) {
    if (isExcluded(f.path)) continue;
    let content: string;
    try {
      content = app.documents.get(f.path)?.getText() ?? await app.vault.read(f.path);
    } catch {
      continue;
    }
    out.push(...parseVaultTasks(f.path, content));
  }
  return out;
}
