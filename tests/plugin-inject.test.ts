// @vitest-environment jsdom
/**
 * ADR-0007: Cordis-style `inject` declarations + typed service registry.
 *
 * Behaviour covered here:
 *
 * 1. The registry provides / looks up / has / withdraws services by name.
 * 2. The manager seeds its registry from the app handle's existing singletons
 *    — it never duplicates a core service.
 * 3. A plugin whose declared services are all present loads normally and can
 *    read a service through `handle.services`.
 * 4. A missing service keeps the plugin disabled and records a `PluginIssue`
 *    (same surface as an onload failure); nothing has been registered yet.
 * 5. Once the service is available, a later `enable()` retries and loads.
 * 6. Plugins that declare no `inject` keep the legacy implicit-dependency
 *    behavior: the handle is still handed over, old behavior unchanged.
 * 7. Disable/enable rounds do not re-register services; the registry stays
 *    seeded once for the manager's lifetime.
 * 8. Withdrawing a running plugin's service does NOT cascade — already-enabled
 *    plugins are not torn down (explicit boundary of this slice).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginManager, type AppHandle, type GeodePlugin } from "@core/plugins";
import { ServiceRegistry } from "@core/pluginServices";

const STORAGE_KEY = "geode.plugins.enabled.v1";

function storedEnabled(id: string): boolean | undefined {
  const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, boolean>;
  return raw[id];
}

function makeHarness() {
  const vault = { tag: "vault" };
  const metadata = { tag: "metadata" };
  const workspace = { tag: "workspace" };
  const documents = { tag: "documents" };
  const disposers: Array<ReturnType<typeof vi.fn>> = [];
  const register = vi.fn(() => {
    const dispose = vi.fn();
    disposers.push(dispose);
    return dispose;
  });
  const events = { on: () => () => undefined };
  const app = {
    vault,
    metadata,
    workspace,
    commands: { register },
    events,
    documents,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  return { manager, vault, metadata, workspace, documents, register, disposers };
}

afterEach(() => {
  localStorage.clear();
});

describe("ServiceRegistry", () => {
  it("reports every service as absent before anything is provided", () => {
    const registry = new ServiceRegistry();
    expect(registry.has("vault")).toBe(false);
    expect(registry.has("documents")).toBe(false);
  });

  it("round-trips a registered service and records its withdrawal", () => {
    const registry = new ServiceRegistry();
    const vault = { tag: "vault" };

    expect(registry.has("vault")).toBe(false);
    registry.provide("vault", vault);
    expect(registry.has("vault")).toBe(true);
    expect(registry.get("vault")).toBe(vault);

    expect(registry.withdraw("vault")).toBe(true);
    expect(registry.has("vault")).toBe(false);
    expect(registry.withdraw("vault")).toBe(false);
    expect(() => registry.get("vault")).toThrow(/service not registered: vault/);
  });

  it("replaces an existing implementation on a second provide", () => {
    const registry = new ServiceRegistry();
    const first = { tag: "first" };
    const second = { tag: "second" };

    registry.provide("vault", first);
    registry.provide("vault", second);
    expect(registry.get("vault")).toBe(second);
  });
});

describe("PluginManager service seeding", () => {
  it("seeds the registry from the existing app-handle singletons without copying them", () => {
    const { manager, vault, metadata, workspace, documents } = makeHarness();

    for (const name of ["vault", "metadata", "workspace", "commands", "events", "documents"] as const) {
      expect(manager.services.has(name)).toBe(true);
    }
    expect(manager.services.get("vault")).toBe(vault);
    expect(manager.services.get("metadata")).toBe(metadata);
    expect(manager.services.get("workspace")).toBe(workspace);
    expect(manager.services.get("documents")).toBe(documents);
  });
});

describe("inject dependency check", () => {
  it("loads a plugin whose declared services are present and exposes the registry on its handle", async () => {
    const { manager, vault, register } = makeHarness();
    const onload = vi.fn(async (handle: AppHandle) => {
      expect(handle.services?.get("vault")).toBe(vault);
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
    });

    await manager.register({ id: "demo", name: "Demo", inject: ["vault"], onload }, "builtin", {
      enabled: false,
    });
    await manager.enable("demo");

    expect(onload).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("demo")).toBe(true);
  });

  it("skips onload and records an issue when a declared service is missing", async () => {
    const { manager, register } = makeHarness();
    manager.services.withdraw("documents");
    const onload = vi.fn(async (handle: AppHandle) => {
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
    });

    await manager.register({ id: "demo", name: "Demo", inject: ["documents"], onload }, "builtin", {
      enabled: false,
    });
    await manager.enable("demo");

    expect(onload).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(manager.isEnabled("demo")).toBe(false);
    expect(manager.getIssues()).toHaveLength(1);
    const issue = manager.getIssues()[0];
    expect(issue.plugin.id).toBe("demo");
    expect(issue.source).toBe("builtin");
    expect(issue.message).toContain("documents");
    expect(manager.getLastError("demo")).toBe(issue.message);
  });

  it("retries and loads once the missing service becomes available", async () => {
    const { manager, documents } = makeHarness();
    manager.services.withdraw("documents");
    const onload = vi.fn(async (handle: AppHandle) => {
      expect(handle.services?.get("documents")).toBe(documents);
    });

    await manager.register({ id: "demo", name: "Demo", inject: ["documents"], onload }, "builtin", {
      enabled: false,
    });
    await manager.enable("demo");
    expect(manager.isEnabled("demo")).toBe(false);
    expect(manager.getIssues()).toHaveLength(1);

    manager.services.provide("documents", documents);
    await manager.enable("demo");
    expect(onload).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("demo")).toBe(true);
    expect(manager.getLastError("demo")).toBeUndefined();
    expect(manager.getIssues()).toHaveLength(0);
  });
});

describe("invalid inject declarations", () => {
  const invalidDeclarations: Array<[string, unknown]> = [
    ["a string", "vault"],
    ["an object", { name: "vault" }],
    ["a number", 42],
  ];

  for (const [label, inject] of invalidDeclarations) {
    it(`records an issue instead of throwing when inject is ${label}`, async () => {
      const { manager } = makeHarness();
      const onload = vi.fn();
      await manager.register(
        { id: "demo", name: "Demo", inject, onload } as GeodePlugin,
        "builtin",
        { enabled: false },
      );

      // The guard runs before `.filter`, so no TypeError escapes `enable()` and
      // the promise settles; the plugin stays disabled with a recorded issue.
      await expect(manager.enable("demo")).resolves.toBeUndefined();
      expect(onload).not.toHaveBeenCalled();
      expect(manager.isEnabled("demo")).toBe(false);
      expect(manager.getIssues()).toHaveLength(1);
      expect(manager.getIssues()[0].message).toContain("invalid inject");
      expect(manager.getLastError("demo")).toBe(manager.getIssues()[0].message);
    });
  }

  it("records a missing-service issue for an unrecognized service name in a valid array", async () => {
    const { manager } = makeHarness();
    const onload = vi.fn();
    await manager.register(
      { id: "demo", name: "Demo", inject: ["vault", "no-such-service"], onload } as GeodePlugin,
      "builtin",
      { enabled: false },
    );

    await manager.enable("demo");
    expect(onload).not.toHaveBeenCalled();
    expect(manager.isEnabled("demo")).toBe(false);
    expect(manager.getIssues()).toHaveLength(1);
    expect(manager.getIssues()[0].message).toContain("no-such-service");
  });
});

describe("backward compatibility", () => {
  it("runs a plugin without inject exactly as before, on the legacy direct members", async () => {
    const { manager, vault, register } = makeHarness();
    const onload = vi.fn(async (handle: AppHandle) => {
      expect(handle.vault).toBe(vault);
      expect(handle.services).toBe(manager.services);
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
    });

    await manager.register({ id: "demo", name: "Demo", onload }, "builtin", { enabled: false });
    await manager.enable("demo");

    expect(onload).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("demo")).toBe(true);
    expect(storedEnabled("demo")).toBe(true);
  });

  it("does not re-register services across disable/enable rounds", async () => {
    const { manager, vault, disposers } = makeHarness();
    const onload = vi.fn(async (handle: AppHandle) => {
      expect(handle.services?.get("vault")).toBe(vault);
      handle.commands.register({ id: "demo:run", title: "Run" } as never);
    });
    await manager.register({ id: "demo", name: "Demo", inject: ["vault"], onload }, "builtin", {
      enabled: false,
    });

    await manager.enable("demo");
    manager.disable("demo");
    expect(manager.isEnabled("demo")).toBe(false);

    await manager.enable("demo");
    expect(onload).toHaveBeenCalledTimes(2);
    expect(manager.isEnabled("demo")).toBe(true);
    // The service was seeded once; the second round resolves the same singleton.
    expect(manager.services.get("vault")).toBe(vault);
    expect(disposers).toHaveLength(2);
    expect(disposers[0]).toHaveBeenCalledTimes(1);
  });

  it("withdrawing a running plugin's service does not cascade-disable it", async () => {
    const { manager, vault } = makeHarness();
    const onunload = vi.fn();
    const onload = vi.fn(async (handle: AppHandle) => {
      expect(handle.services?.get("vault")).toBe(vault);
    });
    await manager.register({ id: "demo", name: "Demo", inject: ["vault"], onload, onunload }, "builtin", {
      enabled: false,
    });
    await manager.enable("demo");
    expect(manager.isEnabled("demo")).toBe(true);

    manager.services.withdraw("vault");
    expect(manager.isEnabled("demo")).toBe(true);
    expect(onunload).not.toHaveBeenCalled();
  });
});
