// @vitest-environment jsdom
/**
 * Plugin lifecycle: `enabled` only flips after `onload` settles, which used to
 * leave two windows open.
 *
 * 1. Two `enable()` calls in flight both ran `onload`, so commands were
 *    registered twice (the second copy leaked: the first teardown released only
 *    one set of disposers).
 * 2. `disable()` during a pending `onload` returned early (`enabled` was still
 *    false), then the load finished, published the plugin as enabled and
 *    persisted `true` — the plugin stayed on with its commands registered and
 *    `onunload` never called.
 *
 * These cases are behavioural: they drive the real manager and count `onload`,
 * command disposers and the persisted flag.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginManager, type AppHandle } from "@core/plugins";

const STORAGE_KEY = "geode.plugins.enabled.v1";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeManager() {
  const disposers: Array<ReturnType<typeof vi.fn>> = [];
  const register = vi.fn(() => {
    const dispose = vi.fn();
    disposers.push(dispose);
    return dispose;
  });
  const app = {
    vault: { remove: vi.fn(async () => {}) },
    commands: { register },
    events: { on: () => () => undefined },
    metadata: {},
    workspace: {},
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  return { manager: new PluginManager(app), register, disposers };
}

function storedEnabled(id: string): boolean | undefined {
  const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, boolean>;
  return raw[id];
}

afterEach(() => {
  localStorage.clear();
});

describe("plugin lifecycle latch", () => {
  it("runs onload once when enable() is called twice before the load settles", async () => {
    const { manager, register, disposers } = makeManager();
    const gate = deferred();
    const onload = vi.fn(async (handle: AppHandle) => {
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
      await gate.promise;
    });
    await manager.register({ id: "demo", name: "Demo", onload }, "builtin", { enabled: false });

    const first = manager.enable("demo");
    const second = manager.enable("demo");
    gate.resolve();
    await Promise.all([first, second]);

    expect(onload).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("demo")).toBe(true);
    expect(storedEnabled("demo")).toBe(true);

    // Exactly one command registration is tracked, so disable() releases it once.
    manager.disable("demo");
    expect(disposers).toHaveLength(1);
    expect(disposers[0]).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("demo")).toBe(false);
  });

  it("ends up disabled when disable() arrives while onload is pending", async () => {
    const { manager, register, disposers } = makeManager();
    const gate = deferred();
    const onunload = vi.fn();
    const onload = vi.fn(async (handle: AppHandle) => {
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
      await gate.promise;
    });
    await manager.register({ id: "demo", name: "Demo", onload, onunload }, "builtin", {
      enabled: false,
    });

    const pending = manager.enable("demo");
    await Promise.resolve();
    expect(onload).toHaveBeenCalledTimes(1);
    expect(onunload).not.toHaveBeenCalled();

    manager.disable("demo"); // the user closes the toggle mid-load
    gate.resolve();
    await pending;

    expect(manager.isEnabled("demo")).toBe(false);
    expect(onunload).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(disposers[0]).toHaveBeenCalledTimes(1); // command unregistered
    expect(storedEnabled("demo")).toBe(false); // never persisted as enabled
    expect(manager.getLastError("demo")).toBeUndefined();

    // A later enable() still works: the latch was released, not stuck.
    await manager.enable("demo");
    expect(manager.isEnabled("demo")).toBe(true);
    expect(onload).toHaveBeenCalledTimes(2);
  });

  it("stays enabled when enable() follows disable() while the load is pending", async () => {
    const { manager, register, disposers } = makeManager();
    const gate = deferred();
    const onunload = vi.fn();
    const onload = vi.fn(async (handle: AppHandle) => {
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
      await gate.promise;
    });
    await manager.register({ id: "demo", name: "Demo", onload, onunload }, "builtin", {
      enabled: false,
    });

    const first = manager.enable("demo");
    manager.disable("demo"); // off mid-load...
    const second = manager.enable("demo"); // ...and back on before it settles
    gate.resolve();
    await Promise.all([first, second]);

    // The last intent wins: one load, nothing torn down, persisted as enabled.
    expect(manager.isEnabled("demo")).toBe(true);
    expect(onload).toHaveBeenCalledTimes(1);
    expect(onunload).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledTimes(1);
    expect(disposers[0]).not.toHaveBeenCalled();
    expect(storedEnabled("demo")).toBe(true);
  });

  it("saves a disable() that arrives before the load fails", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ demo: true }));
    const { manager, disposers } = makeManager();
    let fail!: (err: Error) => void;
    const gate = new Promise<void>((_, reject) => {
      fail = reject;
    });
    const onload = vi.fn(async (handle: AppHandle) => {
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
      await gate;
    });

    const pending = manager.register({ id: "demo", name: "Demo", onload }, "builtin");
    manager.disable("demo"); // the user closes the toggle mid-load
    fail(new Error("onload exploded"));
    await pending;

    expect(manager.isEnabled("demo")).toBe(false);
    expect(manager.getLastError("demo")).toBe("onload exploded");
    expect(disposers[0]).toHaveBeenCalledTimes(1);
    expect(storedEnabled("demo")).toBe(false);

    // The next start must not load it again.
    const next = makeManager();
    await next.manager.register({ id: "demo", name: "Demo", onload }, "builtin");
    expect(onload).toHaveBeenCalledTimes(1);
  });

  it("rolls a failed load back and allows a retry", async () => {
    const { manager, register, disposers } = makeManager();
    const onload = vi
      .fn()
      .mockImplementationOnce(async (handle: AppHandle) => {
        handle.commands.register({ id: "demo:run", title: "Run" } as never);
        throw new Error("onload exploded");
      })
      .mockImplementationOnce(async () => {});
    await manager.register({ id: "demo", name: "Demo", onload }, "builtin", { enabled: false });

    await manager.enable("demo");

    expect(manager.isEnabled("demo")).toBe(false);
    expect(manager.getLastError("demo")).toBe("onload exploded");
    expect(register).toHaveBeenCalledTimes(1);
    expect(disposers[0]).toHaveBeenCalledTimes(1);
    expect(storedEnabled("demo")).not.toBe(true);

    await manager.enable("demo");
    expect(manager.isEnabled("demo")).toBe(true);
    expect(manager.getLastError("demo")).toBeUndefined();
    expect(onload).toHaveBeenCalledTimes(2);
  });
});
