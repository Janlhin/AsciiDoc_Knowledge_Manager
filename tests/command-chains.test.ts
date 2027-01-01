// @vitest-environment jsdom
/**
 * Issue #398 — command chains / macros bound to a single hotkey.
 *
 * Covers sequential await of sync + async command callbacks, cooperative
 * cancellation, self/indirect recursion guards, per-step `available` guards
 * with failure notices, persistence, and hotkey/palette integration.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandRegistry, getCommandName } from "@core/commands";
import {
  chainCommandId,
  commandChainRunner,
  commandChains,
  parseCommandChains,
  registerCommandChainCommands,
  setCommandChains,
  validateCommandChain,
  type CommandChain,
} from "@core/commandChains";
import { loadPinnedCommands, setPinnedCommands } from "@core/commandMru";
import { registerCommandPaletteCommands } from "@features/palette/commandPaletteCommands";

const notice = () => document.querySelector('[data-testid="command-notice"]')?.textContent ?? "";

function registryWith(...commands: Array<{ id: string; callback: () => void | Promise<void>; available?: () => boolean }>) {
  const registry = new CommandRegistry();
  for (const c of commands) registry.register({ id: c.id, name: c.id, callback: c.callback, available: c.available });
  return registry;
}

beforeEach(() => {
  localStorage.clear();
  setCommandChains([]);
  document.body.replaceChildren();
  // reset active stack between tests (cancel is a no-op when idle)
  commandChainRunner.cancel();
});

describe("command chain storage & validation (#398)", () => {
  it("persists chains defensively and restores them on a fresh store read", () => {
    setCommandChains([{ id: "morning", name: "Morning", commands: ["app:a", "app:b"] }]);
    expect(commandChains.get()).toEqual([{ id: "morning", name: "Morning", commands: ["app:a", "app:b"] }]);
    expect(JSON.parse(localStorage.getItem("geode.commandChains") ?? "[]")).toEqual(
      [{ id: "morning", name: "Morning", commands: ["app:a", "app:b"] }],
    );
    localStorage.setItem("geode.commandChains", "{corrupt");
    expect(parseCommandChains(localStorage.getItem("geode.commandChains"))).toEqual([]);
  });

  it("rejects empty names, empty steps, self-reference and indirect cycles", () => {
    const acyclic: CommandChain[] = [
      { id: "b", name: "B", commands: ["app:a"] },
      { id: "c", name: "C", commands: [chainCommandId("b")] },
    ];
    const cyclic: CommandChain[] = [
      { id: "b", name: "B", commands: [chainCommandId("a")] },
      { id: "c", name: "C", commands: [chainCommandId("b")] },
    ];
    expect(validateCommandChain(acyclic, { id: "a", name: "  ", commands: ["app:a"] })).not.toBeNull();
    expect(validateCommandChain(acyclic, { id: "a", name: "A", commands: [] })).not.toBeNull();
    expect(validateCommandChain(acyclic, { id: "a", name: "A", commands: [chainCommandId("a")] })).not.toBeNull();
    expect(validateCommandChain(cyclic, { id: "a", name: "A", commands: [chainCommandId("c")] })).not.toBeNull();
    expect(validateCommandChain(acyclic, { id: "a", name: "A", commands: ["app:a", chainCommandId("b")] })).toBeNull();
    expect(validateCommandChain(cyclic, { id: "b", name: "B2", commands: ["app:a"] })).toBeNull();
    expect(validateCommandChain([], { id: "a", name: "A", commands: ["app:gone"] }, new Set(["app:a"]))).not.toBeNull();
  });
});

describe("command chain execution (#398)", () => {
  it("awaits async callbacks in order between sync steps", async () => {
    const order: string[] = [];
    setCommandChains([{ id: "seq", name: "Sequence", commands: ["app:first", "app:second", "app:third"] }]);
    const registry = registryWith(
      {
        id: "app:first",
        callback: async () => {
          await new Promise((r) => setTimeout(r, 15));
          order.push("first");
        },
      },
      { id: "app:second", callback: () => { order.push("second"); } },
      {
        id: "app:third",
        callback: async () => {
          order.push("third-start");
          await Promise.resolve();
          order.push("third-end");
        },
      },
    );
    const result = await commandChainRunner.run("seq", registry, () => {});
    expect(result.ok).toBe(true);
    expect(order).toEqual(["first", "second", "third-start", "third-end"]);
  });

  it("checks available() before each step, aborts and notifies on failure", async () => {
    const order: string[] = [];
    setCommandChains([{ id: "gated", name: "Gated", commands: ["app:ok", "app:blocked", "app:after"] }]);
    const registry = registryWith(
      { id: "app:ok", callback: () => { order.push("ok"); } },
      { id: "app:blocked", callback: () => { order.push("blocked"); }, available: () => false },
      { id: "app:after", callback: () => { order.push("after"); } },
    );
    const onFailure = vi.fn();
    const result = await commandChainRunner.run("gated", registry, onFailure);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("unavailable");
    expect(result.commandId).toBe("app:blocked");
    expect(order).toEqual(["ok"]);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0]).toContain("app:blocked");
    await commandChainRunner.run("gated", registry); // default notice
    expect(notice()).toContain("app:blocked");
  });

  it("aborts on an unknown command or a throwing/rejecting callback", async () => {
    const order: string[] = [];
    setCommandChains(
      [
        { id: "missing", name: "Missing", commands: ["app:ok", "app:gone", "app:after"] },
        { id: "boom", name: "Boom", commands: ["app:ok", "app:reject", "app:after"] },
      ],
    );
    const registry = registryWith(
      { id: "app:ok", callback: () => { order.push("ok"); } },
      { id: "app:after", callback: () => { order.push("after"); } },
      { id: "app:reject", callback: async () => { await Promise.resolve(); throw new Error("boom"); } },
    );
    const r1 = await commandChainRunner.run("missing", registry, () => {});
    expect(r1.reason).toBe("unknown-command");
    expect(r1.commandId).toBe("app:gone");
    const r2 = await commandChainRunner.run("boom", registry, () => {});
    expect(r2.reason).toBe("failed");
    expect(r2.commandId).toBe("app:reject");
    expect(order).toEqual(["ok", "ok"]);
  });

  it("cancels between steps without launching the remaining commands", async () => {
    let releaseFirst: (() => void) | null = null;
    const order: string[] = [];
    setCommandChains([{ id: "long", name: "Long", commands: ["app:wait", "app:next"] }]);
    const registry = registryWith(
      {
        id: "app:wait",
        callback: () =>
          new Promise<void>((resolve) => {
            releaseFirst = resolve;
          }),
      },
      { id: "app:next", callback: () => { order.push("next"); } },
    );
    expect(commandChainRunner.isRunning()).toBe(false);
    expect(commandChainRunner.cancel()).toBe(false);
    const running = commandChainRunner.run("long", registry, () => {});
    expect(commandChainRunner.isRunning()).toBe(true);
    expect(commandChainRunner.cancel()).toBe(true);
    releaseFirst?.();
    const result = await running;
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("cancelled");
    expect(order).toEqual([]);
    expect(commandChainRunner.isRunning()).toBe(false);
  });

  it("guards against self-reference and indirect recursion at runtime", async () => {
    let calls = 0;
    setCommandChains([
      { id: "a", name: "A", commands: ["app:step", chainCommandId("b")] },
      { id: "b", name: "B", commands: [chainCommandId("a")] },
      { id: "self", name: "Self", commands: [chainCommandId("self")] },
    ]);
    // self-reference guard must not depend on save-time validation
    const registry = registryWith({ id: "app:step", callback: () => { calls += 1; } });
    const dispose = registerCommandChainCommands(registry);
    try {
      const r1 = await commandChainRunner.run("a", registry, () => {});
      expect(r1.reason).toBe("recursion");
      expect(calls).toBe(1);
      const r2 = await commandChainRunner.run("self", registry, () => {});
      expect(r2.reason).toBe("recursion");
    } finally {
      dispose();
    }
  });
});

describe("command chain registration & hotkey/palette integration (#398)", () => {
  it("registers chain commands as normal commands, supports hotkeys and pins, and cleans up on delete", () => {
    const registry = registryWith();
    const dispose = registerCommandChainCommands(registry);
    setCommandChains([{ id: "daily", name: "Daily routine", commands: ["app:ok"] }]);
    const id = chainCommandId("daily");
    expect(getCommandName(registry.get(id)!)).toBe("Daily routine");
    expect(registry.list().some((c) => c.id === id)).toBe(true);

    registry.setHotkeyOverride(id, "Mod+Shift+K");
    expect(registry.getEffectiveHotkey(id)).toBe("Mod+Shift+K");
    setPinnedCommands("Vault", [id]);
    expect(loadPinnedCommands("Vault")).toContain(id);

    // edit keeps the id + hotkey override and updates the name
    setCommandChains([{ id: "daily", name: "Renamed", commands: ["app:ok", "app:ok"] }]);
    expect(getCommandName(registry.get(id)!)).toBe("Renamed");
    expect(registry.getEffectiveHotkey(id)).toBe("Mod+Shift+K");

    // delete unregisters and clears the override
    setCommandChains([]);
    expect(registry.get(id)).toBeUndefined();
    expect(registry.hasHotkeyOverride(id)).toBe(false);
    dispose();
  });

  it("exposes manage/cancel commands from the palette plugin and fires a hotkey-bound chain", async () => {
    const registry = registryWith({ id: "app:step", callback: () => {} });
    const openModal = vi.fn();
    const app = { workspace: { openModal }, commands: registry } as never;
    const disposers = registerCommandPaletteCommands(app);
    try {
      expect(registry.get("app:manage-command-chains")).toBeDefined();
      expect(registry.get("app:cancel-command-chain")?.available?.()).toBe(false);
      registry.execute("app:manage-command-chains");
      expect(openModal).toHaveBeenCalledWith("settings");

      setCommandChains([{ id: "k", name: "K", commands: ["app:step"] }]);
      const id = chainCommandId("k");
      registry.setHotkeyOverride(id, "Mod+Shift+K");
      const key = { key: "K", code: "KeyK", ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, isComposing: false, preventDefault: vi.fn(), stopPropagation: vi.fn() };
      expect(registry.handleKeydown(key as never)).toBe(true);
      expect(registry.get("app:cancel-command-chain")?.available?.()).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(registry.get("app:cancel-command-chain")?.available?.()).toBe(false);
    } finally {
      for (const dispose of disposers) dispose();
    }
  });
});
