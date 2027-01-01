/**
 * Issue #398 — "Manage command chains" panel inside Settings → Command palette.
 *
 * Pick existing commands in order, name the sequence, save it, then bind a
 * hotkey (Settings → Hotkeys) or pin it (Settings → Command palette) exactly
 * like any built-in command. Reuses the existing `.cmdpalette-*` styles so no
 * new stylesheet rules are needed.
 */
import { useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import {
  chainCommandId,
  commandChainRunner,
  commandChains,
  newChainId,
  setCommandChains,
  validateCommandChain,
  type CommandChain,
} from "@core/commandChains";
import { loadPinnedCommands, setPinnedCommands } from "@core/commandMru";
import { getCommandName } from "@core/commands";
import { useI18n } from "@core/i18n";
import { useStore } from "@core/store";

export function CommandChainManager() {
  const app = useApp();
  const t = useI18n();
  const chains = useStore(commandChains);
  const running = useStore(commandChainRunner.running);
  useStore(app.commands.revision); // keep command labels / chain commands fresh
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [steps, setSteps] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  const byId = new Map(app.commands.list().map((cmd) => [cmd.id, cmd]));
  const labelOf = (id: string): string => {
    const cmd = byId.get(id);
    return cmd ? getCommandName(cmd) : id;
  };
  const q = query.trim().toLowerCase();
  const candidates = q
    ? app.commands
        .list()
        .filter(
          (cmd) =>
            cmd.available?.() !== false &&
            (getCommandName(cmd).toLowerCase().includes(q) || cmd.id.toLowerCase().includes(q)),
        )
        .slice(0, 50)
    : [];

  const reset = () => {
    setEditingId(null);
    setName("");
    setSteps([]);
    setQuery("");
    setError(null);
  };
  const startEdit = (chain: CommandChain) => {
    setEditingId(chain.id);
    setName(chain.name);
    setSteps([...chain.commands]);
    setQuery("");
    setError(null);
  };
  const save = () => {
    const draft: CommandChain = {
      id: editingId ?? newChainId(chains),
      name: name.trim(),
      commands: [...steps],
    };
    const known = new Set(app.commands.list().map((cmd) => cmd.id));
    const problem = validateCommandChain(chains, draft, known);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setCommandChains(
      editingId !== null
        ? chains.map((c) => (c.id === editingId ? draft : c))
        : [...chains, draft],
    );
    reset();
  };
  const remove = (id: string) => {
    setCommandChains(chains.filter((c) => c.id !== id));
    app.commands.clearHotkeyOverride(chainCommandId(id));
    const vault = app.vault.vaultName;
    setPinnedCommands(
      vault,
      loadPinnedCommands(vault).filter((p) => p !== chainCommandId(id)),
    );
    if (editingId === id) reset();
  };

  return (
    <div data-testid="cmdchain-manager">
      <h3 className="cmdpalette-pinned-heading">{t("settings.chain.heading")}</h3>
      <p className="settings-note">{t("settings.chain.note")}</p>

      {running && (
        <div className="cmdpalette-pinned-row" data-testid="cmdchain-running">
          <span className="cmdpalette-pinned-name">{t("settings.chain.cancelRunning")}</span>
          <button
            className="settings-action-btn"
            type="button"
            data-testid="cmdchain-cancel"
            onClick={() => commandChainRunner.cancel()}
          >
            {t("settings.chain.cancelEdit")}
          </button>
        </div>
      )}

      <div className="cmdpalette-add" data-testid="cmdchain-editor">
        <label className="cmdpalette-add-label">{t("settings.chain.name")}</label>
        <input
          className="cmdpalette-add-input"
          type="text"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          placeholder={t("settings.chain.namePlaceholder")}
          spellCheck={false}
          aria-label={t("settings.chain.name")}
          data-testid="cmdchain-name-input"
        />

        <label className="cmdpalette-add-label">{t("settings.chain.steps")}</label>
        <div className="cmdpalette-pinned-list" data-testid="cmdchain-steps">
          {steps.length === 0 ? (
            <div className="settings-empty" data-testid="cmdchain-steps-empty">
              {t("settings.chain.noSteps")}
            </div>
          ) : (
            steps.map((id, i) => (
              <div className="cmdpalette-pinned-row" key={`${id}-${i}`} data-testid="cmdchain-step">
                <span className="cmdpalette-pinned-name">
                  {i + 1}. {labelOf(id)}
                </span>
                <button
                  className="cmdpalette-unpin"
                  type="button"
                  title={t("settings.chain.delete")}
                  aria-label={t("settings.chain.delete")}
                  data-testid="cmdchain-step-remove"
                  onClick={() => setSteps(steps.filter((_, j) => j !== i))}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            ))
          )}
        </div>

        <label className="cmdpalette-add-label">{t("settings.chain.pickCommand")}</label>
        <input
          className="cmdpalette-add-input"
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("settings.chain.pickCommand")}
          spellCheck={false}
          aria-label={t("settings.chain.pickCommand")}
          data-testid="cmdchain-picker-input"
        />
        {q && (
          <div className="cmdpalette-add-list" role="listbox" data-testid="cmdchain-picker-list">
            {candidates.length === 0 ? (
              <div className="cmdpalette-add-empty">{t("settings.cmdPalette.noMatch")}</div>
            ) : (
              candidates.map((cmd) => (
                <button
                  key={cmd.id}
                  className="cmdpalette-add-item"
                  type="button"
                  role="option"
                  data-id={cmd.id}
                  data-testid="cmdchain-picker-item"
                  onClick={() => {
                    setSteps([...steps, cmd.id]);
                    setQuery("");
                    setError(null);
                  }}
                >
                  {getCommandName(cmd)}
                </button>
              ))
            )}
          </div>
        )}

        {error && (
          <div className="settings-note" data-testid="cmdchain-error">
            {error}
          </div>
        )}
        <div className="settings-plugin-reset-row">
          <button
            className="settings-action-btn"
            type="button"
            data-testid="cmdchain-save"
            onClick={save}
          >
            {t("settings.chain.save")}
          </button>
          {editingId !== null && (
            <button
              className="settings-action-btn"
              type="button"
              data-testid="cmdchain-cancel-edit"
              onClick={reset}
            >
              {t("settings.chain.cancelEdit")}
            </button>
          )}
        </div>
      </div>

      {chains.length === 0 ? (
        <div className="settings-empty" data-testid="cmdchain-empty">
          {t("settings.chain.empty")}
        </div>
      ) : (
        <div className="cmdpalette-pinned-list" data-testid="cmdchain-list">
          {chains.map((chain) => (
            <div
              className="cmdpalette-pinned-row"
              key={chain.id}
              data-testid={`cmdchain-row-${chain.id}`}
            >
              <span className="cmdpalette-pinned-name">
                {chain.name} <span className="setting-desc">({chain.commands.length})</span>
              </span>
              <button
                className="settings-action-btn"
                type="button"
                data-testid={`cmdchain-edit-${chain.id}`}
                onClick={() => startEdit(chain)}
              >
                {t("settings.chain.edit")}
              </button>
              <button
                className="cmdpalette-unpin"
                type="button"
                title={t("settings.chain.delete")}
                aria-label={t("settings.chain.delete")}
                data-testid={`cmdchain-delete-${chain.id}`}
                onClick={() => remove(chain.id)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
