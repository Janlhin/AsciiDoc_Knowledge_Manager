/**
 * Command chains / macros (issue #398) — an ordered sequence of existing
 * commands registered as a normal command (`chain:<id>`), so hotkey overrides,
 * command-palette pinning and MRU all work without special cases.
 *
 * Storage lives in core (global localStorage, like hotkey overrides) rather
 * than per-vault: the manager UI (`features/settings`) owns editing, while the
 * `command-palette` plugin owns syncing chains into the CommandRegistry.
 * Execution is sequential: each step is awaited (sync or async callbacks),
 * `available()` is checked immediately before each step, and cancellation is
 * cooperative — checked between steps, never able to abort an in-flight
 * callback that the platform does not expose a cancellation token for.
 */
import { CommandRegistry, getCommandName } from "./commands";
import { t } from "./i18n";
import { Store } from "./store";

const STORAGE_KEY = "geode.commandChains";
export const CHAIN_PREFIX = "chain:";
export const MANAGE_CHAINS_COMMAND_ID = "app:manage-command-chains";
export const CANCEL_CHAIN_COMMAND_ID = "app:cancel-command-chain";

export interface CommandChain {
  /** id suffix; the registered command id is `chain:${id}` */
  id: string;
  /** user-defined display name */
  name: string;
  /** registered command ids, in execution order */
  commands: string[];
}

export type ChainFailureReason =
  | "unknown-command"
  | "unavailable"
  | "recursion"
  | "cancelled"
  | "failed";

export interface ChainRunResult {
  ok: boolean;
  reason?: ChainFailureReason;
  /** step that caused the abort, if any */
  commandId?: string;
  /** localized message already surfaced to the user */
  message?: string;
}

/** The registered command id for a chain suffix. */
export function chainCommandId(id: string): string {
  return `${CHAIN_PREFIX}${id}`;
}

export function parseCommandChains(raw: string | null): CommandChain[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CommandChain[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = rec.id;
      const name = rec.name;
      const steps = rec.commands;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      if (typeof name !== "string" || !name.trim()) continue;
      if (!Array.isArray(steps) || !steps.every((s): s is string => typeof s === "string" && s.length > 0)) continue;
      seen.add(id);
      out.push({ id, name, commands: steps });
    }
    return out;
  } catch {
    return [];
  }
}

function loadChains(): CommandChain[] {
  try {
    return parseCommandChains(localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

/** Live chain list; every mutation persists globally and notifies listeners. */
export const commandChains = new Store<CommandChain[]>(loadChains());

export function setCommandChains(next: ReadonlyArray<CommandChain>): void {
  const clean = next.map((c) => ({ id: c.id, name: c.name.trim(), commands: [...c.commands] }));
  commandChains.set(clean);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    /* storage unavailable — chains stay session-local */
  }
}

/** Generate a fresh chain id suffix that avoids collisions with existing chains. */
export function newChainId(existing: ReadonlyArray<CommandChain> = commandChains.get()): string {
  const used = new Set(existing.map((c) => c.id));
  let id = "";
  do {
    id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  } while (used.has(id));
  return id;
}

/**
 * Validate a chain draft before saving: non-empty name/steps, known command ids,
 * and no direct or indirect self-reference through other stored chains.
 * Returns a localized error message, or null when valid.
 */
export function validateCommandChain(
  chains: ReadonlyArray<CommandChain>,
  draft: CommandChain,
  knownCommandIds?: ReadonlySet<string>,
): string | null {
  if (!draft.name.trim()) return t("settings.chain.error.emptyName");
  if (draft.commands.length === 0) return t("settings.chain.error.emptySteps");
  if (knownCommandIds) {
    for (const id of draft.commands) {
      if (!knownCommandIds.has(id)) return t("settings.chain.error.unknown", { id });
    }
  }
  // Graph over stored chains (excluding the draft's own previous version) to
  // detect a cycle that would reach this chain again.
  const graph = new Map<string, string[]>();
  for (const c of chains) {
    if (c.id === draft.id) continue;
    graph.set(chainCommandId(c.id), c.commands);
  }
  const target = chainCommandId(draft.id);
  const visited = new Set<string>();
  const stack = [...draft.commands];
  while (stack.length > 0) {
    const id = stack.pop() ?? "";
    if (id === target) return t("settings.chain.error.recursion");
    if (visited.has(id)) continue;
    visited.add(id);
    for (const next of graph.get(id) ?? []) stack.push(next);
  }
  return null;
}

/** Mirror the app-level command toast so chain failures are visible to the user. */
export function showChainNotice(message: string): void {
  if (typeof document === "undefined") return;
  document.querySelector("[data-testid='command-notice']")?.remove();
  const el = document.createElement("div");
  el.className = "command-notice";
  el.textContent = message;
  el.setAttribute("data-testid", "command-notice");
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 3000);
}

interface ActiveFrame {
  id: string;
  cancelRequested: boolean;
}

function isChainRunResult(value: unknown): value is ChainRunResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ChainRunResult).ok === "boolean"
  );
}

/** Sequential runner with cooperative cancellation and a recursion guard. */
export class CommandChainRunner {
  /** reactive running flag for the manager UI's cancel button */
  readonly running = new Store(false);
  private active: ActiveFrame[] = [];

  isRunning(): boolean {
    return this.active.length > 0;
  }

  /** Request cancellation of the active chain (and any nested chain); returns
   *  false when no chain is running. */
  cancel(): boolean {
    if (this.active.length === 0) return false;
    for (const frame of this.active) frame.cancelRequested = true;
    return true;
  }

  async run(
    id: string,
    registry: CommandRegistry,
    onFailure: (message: string) => void = showChainNotice,
  ): Promise<ChainRunResult> {
    const fail = (reason: ChainFailureReason, message: string, commandId?: string): ChainRunResult => {
      onFailure(message);
      return { ok: false, reason, commandId, message };
    };
    const chain = commandChains.get().find((c) => c.id === id);
    if (!chain) return fail("unknown-command", t("settings.chain.error.unknown", { id: chainCommandId(id) }));
    if (this.active.some((f) => f.id === id)) {
      return fail("recursion", t("settings.chain.error.recursion"));
    }
    const frame: ActiveFrame = { id, cancelRequested: false };
    this.active.push(frame);
    this.running.set(true);
    try {
      for (const cmdId of chain.commands) {
        if (this.active.some((f) => f.cancelRequested)) {
          return fail("cancelled", t("settings.chain.error.cancelled"), cmdId);
        }
        const cmd = registry.get(cmdId);
        if (!cmd) {
          return fail("unknown-command", t("settings.chain.error.unknown", { id: cmdId }), cmdId);
        }
        const name = getCommandName(cmd);
        if (cmd.available?.() === false) {
          return fail("unavailable", t("settings.chain.error.unavailable", { name }), cmdId);
        }
        try {
          const stepResult: unknown = await cmd.callback();
          // A nested chain command returns its ChainRunResult; propagate its
          // failure (e.g. recursion / unavailable / cancelled) rather than
          // silently treating the nested chain as a successful step.
          if (isChainRunResult(stepResult) && !stepResult.ok) {
            return {
              ok: false,
              reason: stepResult.reason,
              commandId: cmdId,
              message: stepResult.message,
            };
          }
        } catch (err) {
          console.error(`[command-chains] step "${cmdId}" failed`, err);
          return fail("failed", t("settings.chain.error.failed", { name }), cmdId);
        }
      }
      return { ok: true };
    } finally {
      const index = this.active.indexOf(frame);
      if (index >= 0) this.active.splice(index, 1);
      this.running.set(this.active.length > 0);
    }
  }
}

export const commandChainRunner = new CommandChainRunner();

/**
 * Keep `chain:<id>` commands in sync with the stored chain list. Chain commands
 * are ordinary registry entries, so `setHotkeyOverride`, `findHotkeyConflicts`,
 * palette pinning and MRU work unchanged; deleting a chain unregisters it.
 * Returns a disposer that removes all chain commands and unsubscribes.
 */
export function registerCommandChainCommands(registry: CommandRegistry): () => void {
  let disposers: Array<() => void> = [];
  let registeredIds: string[] = [];
  const sync = () => {
    for (const dispose of disposers) dispose();
    disposers = [];
    const chains = commandChains.get();
    const wanted = new Set(chains.map((c) => chainCommandId(c.id)));
    for (const id of registeredIds) {
      if (!wanted.has(id)) registry.clearHotkeyOverride(id);
    }
    registeredIds = [...wanted];
    for (const chain of chains) {
      // Register via the base prototype: chain commands are owned by this
      // sync's disposer (not individually by a plugin's command proxy), so
      // saving/editing a chain cannot leak tracked disposers.
      disposers.push(
        CommandRegistry.prototype.register.call(registry, {
          id: chainCommandId(chain.id),
          name: () => chain.name,
          callback: () => commandChainRunner.run(chain.id, registry),
        }),
      );
    }
  };
  sync();
  const unsubscribe = commandChains.subscribe(sync);
  return () => {
    unsubscribe();
    for (const dispose of disposers) dispose();
    disposers = [];
  };
}
