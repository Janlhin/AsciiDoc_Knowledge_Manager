/**
 * Issue #381 — vault-wide task panel (right sidebar).
 *
 * Read-only overview + single-item checkbox toggle: Markdown `- [ ]` and
 * AsciiDoc `%interactive` items are unified by `core/vaultTasks`, grouped by
 * status (todo → done) and directory. A click writes back one character to the
 * source file through `DocumentManager.applyVerifiedLineEdit` (open-buffer +
 * source-line validation), never reordering or rewriting whole documents.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import { useStore } from "@core/store";
import { useI18n } from "@core/i18n";
import { excludedRaw } from "@core/excludedFiles";
import {
  collectVaultTasks,
  groupVaultTasks,
  planVaultTaskToggle,
  type VaultTask,
} from "@core/vaultTasks";
import "./tasks.scss";

export function TasksPanel() {
  const app = useApp();
  const t = useI18n();
  const tree = useStore(app.vault.tree);
  const metaRev = useStore(app.metadata.revision);
  const excluded = useStore(excludedRaw);

  const [tasks, setTasks] = useState<VaultTask[]>([]);
  const scanId = useRef(0);

  const refresh = useCallback(() => {
    const id = ++scanId.current;
    void collectVaultTasks(app).then((found) => {
      if (id === scanId.current) setTasks(found);
    });
  }, [app]);

  useEffect(() => {
    refresh();
  }, [refresh, tree, metaRev, excluded]);

  // Re-scan on local editor transactions and saved file changes, debounced so
  // typing in an open note does not rescan the whole vault on every keystroke.
  useEffect(() => {
    let timer: number | null = null;
    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        refresh();
      }, 250);
    };
    const offChanged = app.events.on("document:changed", schedule);
    const offModified = app.events.on("file:modified", schedule);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      offChanged();
      offModified();
    };
  }, [app, refresh]);

  const groups = groupVaultTasks(tasks);

  const toggle = (task: VaultTask) => {
    void app.documents
      .applyVerifiedLineEdit(task.path, task.line, task.sourceText, (source, line) => {
        const edit = planVaultTaskToggle(task.path, source, line, task.sourceText);
        return edit ? [edit] : null;
      })
      .then(() => refresh());
  };

  const renderStatus = (status: typeof groups.todo) => (
    <section className="tasks-status" data-testid={`tasks-group-${status.key}`}>
      <div className="tasks-status-header">
        <span>{t(status.key === "todo" ? "tasks.todo" : "tasks.done")}</span>
        <span className="tasks-count">{status.total}</span>
      </div>
      {status.folders.map((folder) => (
        <div className="tasks-folder" key={folder.folder || "root"}>
          <div className="tasks-folder-name">
            {folder.folder || t("tasks.root")}
          </div>
          {folder.files.map((file) => (
            <div className="tasks-file" key={file.path}>
              <div
                className="tasks-file-name"
                title={file.path}
                onClick={() => app.workspace.openFile(file.path)}
              >
                {file.path.split("/").pop()}
                <span className="tasks-format">{file.format === "adoc" ? "ADOC" : "MD"}</span>
              </div>
              {file.tasks.map((task) => (
                <label className="tasks-row" key={task.id} title={`${task.path}:${task.line + 1}`}>
                  <input
                    type="checkbox"
                    className="task-checkbox"
                    data-testid="vault-task-checkbox"
                    data-task-id={task.id}
                    aria-label={t("tasks.toggleLabel")}
                    checked={task.checked}
                    onChange={() => toggle(task)}
                  />
                  <span className={task.checked ? "tasks-text is-checked" : "tasks-text"}>
                    {task.text}
                  </span>
                </label>
              ))}
            </div>
          ))}
        </div>
      ))}
    </section>
  );

  return (
    <div className="tasks-panel" data-testid="tasks-panel">
      <div className="panel-header">{t("tasks.title")}</div>
      <div className="tasks-body">
        {groups.total === 0 ? (
          <div className="tasks-empty">{t("tasks.empty")}</div>
        ) : (
          <>
            {groups.todo.total > 0 && renderStatus(groups.todo)}
            {groups.done.total > 0 && renderStatus(groups.done)}
          </>
        )}
      </div>
    </div>
  );
}
