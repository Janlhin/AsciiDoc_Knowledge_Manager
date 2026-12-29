// @vitest-environment jsdom
/**
 * ADR-0008: plugin capability seam.
 *
 * Behaviour covered here:
 *
 * 1. The effective capability set derives from source + declared permissions:
 *    built-in / Obsidian-compat legacy tier gets everything; external tier
 *    gets only its recognized declarations, unknown entries dropped.
 * 2. The gate passes allowed calls, throws `CapabilityDeniedError` carrying
 *    plugin id / source / permission otherwise, and reports the denial
 *    through the manager's issue surface before throwing.
 * 3. Built-in and compat paths keep handing over the same Vault object and
 *    keep working without declaring permissions.
 * 4. External plugins are gated on the sanctioned AppHandle surface: a
 *    declared write / network call reaches the backend; an undeclared one is
 *    refused with no backend side effect and a recorded issue.
 * 5. The seam coexists with the ADR-0007 `inject` registry; repeated
 *    enable/disable rounds keep gating consistently.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CapabilityDeniedError,
  createCapabilityGate,
  deriveEffectivePermissions,
  isLegacySource,
} from "@core/pluginCapabilities";
import { PLUGIN_PERMISSIONS, type PluginPermission } from "@core/pluginPermissions";
import { PluginManager, type AppHandle } from "@core/plugins";

const mocks = vi.hoisted(() => ({ httpRequest: vi.fn() }));
vi.mock("@core/net", () => ({ httpRequest: mocks.httpRequest }));

afterEach(() => {
  localStorage.clear();
  mocks.httpRequest.mockClear();
  vi.restoreAllMocks();
});

function makeVault() {
  return {
    read: vi.fn(async () => "content"),
    modify: vi.fn(async () => {}),
    create: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  };
}

function makeHarness() {
  const vault = makeVault();
  const register = vi.fn(() => () => undefined);
  const app = {
    vault,
    metadata: {},
    workspace: {},
    commands: { register },
    events: { on: () => () => undefined },
    documents: {},
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  return { manager, vault, register };
}

declare global {
  interface Window {
    __ADKM_HANDLE?: AppHandle;
  }
}

function captureHandle(onload: (handle: AppHandle) => void | Promise<void>) {
  return async (handle: AppHandle) => {
    window.__ADKM_HANDLE = handle;
    await onload(handle);
  };
}

describe("effective capability derivation", () => {
  it("grants every recognized permission to legacy sources", () => {
    for (const source of ["builtin", "obsidian"] as const) {
      const effective = deriveEffectivePermissions(source, []);
      expect([...effective]).toEqual([...PLUGIN_PERMISSIONS]);
    }
    expect(isLegacySource("builtin")).toBe(true);
    expect(isLegacySource("obsidian")).toBe(true);
    expect(isLegacySource("external")).toBe(false);
  });

  it("grants only declared, recognized permissions to external plugins", () => {
    const effective = deriveEffectivePermissions("external", ["network", "clipboard"]);
    expect([...effective]).toEqual(["network", "clipboard"]);
  });

  it("drops unknown permission strings and leaves the empty set", () => {
    const effective = deriveEffectivePermissions("external", ["network", "shell", 42]);
    expect([...effective]).toEqual(["network"]);
    expect(deriveEffectivePermissions("external", [])).toEqual(new Set());
    expect(deriveEffectivePermissions("external", undefined)).toEqual(new Set());
  });
});

describe("capability gate", () => {
  it("passes an allowed capability and throws a typed error otherwise", () => {
    const onDenied = vi.fn();
    const gate = createCapabilityGate(
      { id: "ext-one", source: "external", permissions: ["network"] },
      onDenied,
    );
    gate.check("network");
    expect(onDenied).not.toHaveBeenCalled();

    expect(() => gate.check("vault.write")).toThrow(CapabilityDeniedError);
    const err = vi.mocked(onDenied).mock.calls[0][0] as CapabilityDeniedError;
    expect(err.pluginId).toBe("ext-one");
    expect(err.source).toBe("external");
    expect(err.permission).toBe("vault.write");
    expect(onDenied).toHaveBeenCalledTimes(1);
  });
});

describe("manager: built-in legacy path is unrestricted", () => {
  it("hands over the same Vault object and works without declared permissions", async () => {
    const { manager, vault, register } = makeHarness();
    const onload = vi.fn(captureHandle((handle) => {
      expect(handle.vault).toBe(vault);
      void handle.vault.modify("a.md", "x");
      void handle.vault.read("a.md");
      register.mockClear();
    }));

    await manager.register({ id: "core-ish", name: "Core-ish", onload }, "builtin", {
      enabled: false,
    });
    await manager.enable("core-ish");

    expect(onload).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("core-ish")).toBe(true);
    expect(vault.modify).toHaveBeenCalledWith("a.md", "x");
    expect(vault.read).toHaveBeenCalledWith("a.md");
  });
});

describe("manager: external plugin seam", () => {
  it("allows declared write and network calls, reaches the backend", async () => {
    const { manager, vault } = makeHarness();
    mocks.httpRequest.mockResolvedValue({ status: 200, headers: {}, bodyBase64: "" });
    const onload = vi.fn(captureHandle(async (handle) => {
      await handle.vault.modify("a.md", "x");
      await handle.requestUrl!({ url: "https://example.com" });
    }));

    await manager.register(
      { id: "ext-full", name: "Ext Full", permissions: ["vault.write", "network"], onload },
      "external",
      { enabled: false },
    );
    await manager.enable("ext-full");

    expect(manager.isEnabled("ext-full")).toBe(true);
    expect(vault.modify).toHaveBeenCalledWith("a.md", "x");
    expect(mocks.httpRequest).toHaveBeenCalledWith({ url: "https://example.com" });
    expect(manager.getIssues()).toHaveLength(0);
  });

  it("refuses an undeclared write with no backend side effect and a recorded issue", async () => {
    const { manager, vault } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    await manager.register(
      { id: "ext-naked", name: "Ext Naked", permissions: ["network"], onload },
      "external",
      { enabled: false },
    );
    await manager.enable("ext-naked");
    expect(manager.isEnabled("ext-naked")).toBe(true);

    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).not.toHaveBeenCalled();
    expect(vault.create).not.toHaveBeenCalled();

    const issues = manager.getIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0].plugin.id).toBe("ext-naked");
    expect(issues[0].source).toBe("external");
    expect(issues[0].message).toContain("vault.write");
  });

  it("refuses an undeclared network call even when a write permission is declared", async () => {
    const { manager } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    await manager.register(
      { id: "ext-write-only", name: "Ext Write", permissions: ["vault.write"], onload },
      "external",
      { enabled: false },
    );
    await manager.enable("ext-write-only");

    await expect(storedHandle!.requestUrl!({ url: "https://example.com" })).rejects.toThrow(
      CapabilityDeniedError,
    );
    expect(mocks.httpRequest).not.toHaveBeenCalled();
  });

  it("grants nothing to an external plugin that omits permissions entirely", async () => {
    const { manager, vault } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    await manager.register({ id: "ext-empty", name: "Ext Empty", onload }, "external", {
      enabled: false,
    });
    await manager.enable("ext-empty");

    await expect(storedHandle!.vault.remove("a.md")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.remove).not.toHaveBeenCalled();
  });

  it("keeps gating consistently across disable/enable rounds", async () => {
    const { manager, vault } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onunload = vi.fn();
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    await manager.register(
      { id: "ext-rounds", name: "Ext Rounds", permissions: [], onload, onunload },
      "external",
      { enabled: false },
    );
    await manager.enable("ext-rounds");
    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);

    manager.disable("ext-rounds");
    await manager.enable("ext-rounds");
    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).not.toHaveBeenCalled();
    expect(onload).toHaveBeenCalledTimes(2);
  });

  it("coexists with the ADR-0007 inject registry", async () => {
    const { manager, vault } = makeHarness();
    const onload = vi.fn(captureHandle((handle) => {
      expect(handle.services?.get("vault")).toBe(vault);
      // network declared; the inject registry still works alongside the gate
    }));

    await manager.register(
      {
        id: "ext-inject",
        name: "Ext Inject",
        inject: ["vault"],
        permissions: ["network"],
        onload,
      },
      "external",
      { enabled: false },
    );
    await manager.enable("ext-inject");

    expect(manager.isEnabled("ext-inject")).toBe(true);
    expect(manager.getIssues()).toHaveLength(0);
  });

  it.each([
    ["object", { "vault.write": true }],
    ["number", 42],
    ["boolean", true],
    ["string", "vault.write"],
  ])("treats a malformed permissions %s as undeclared and records a clear issue", async (_label, bad) => {
    const { manager, vault } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    await manager.register(
      { id: `ext-bad-${_label}`, name: "Ext Bad", permissions: bad as never, onload },
      "external",
      { enabled: false },
    );
    await manager.enable(`ext-bad-${_label}`);

    // The plugin still loads, but the effective set is empty — no generic TypeError.
    expect(manager.isEnabled(`ext-bad-${_label}`)).toBe(true);
    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).not.toHaveBeenCalled();

    const note = manager.getIssues().find((i) => i.message.includes("invalid permissions"));
    expect(note).toBeDefined();
    expect(note!.source).toBe("external");
  });

  it("drops an unknown permission string, keeps the recognized one, and records an issue", async () => {
    const { manager, vault } = makeHarness();
    mocks.httpRequest.mockResolvedValue({ status: 200, headers: {}, bodyBase64: "" });
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    await manager.register(
      { id: "ext-mixed", name: "Ext Mixed", permissions: ["network", "shell"], onload },
      "external",
      { enabled: false },
    );
    await manager.enable("ext-mixed");

    // `network` survives; `shell` is dropped, so the write seam still refuses.
    await storedHandle!.requestUrl!({ url: "https://example.com" });
    expect(mocks.httpRequest).toHaveBeenCalledWith({ url: "https://example.com" });
    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).not.toHaveBeenCalled();

    const note = manager.getIssues().find((i) => i.message.includes("shell"));
    expect(note).toBeDefined();
    expect(note!.source).toBe("external");
  });

  it("treats a frozen declaration as undeclared and records an issue", async () => {
    const { manager, vault } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    const frozen = Object.freeze({
      id: "ext-frozen",
      name: "Ext Frozen",
      permissions: ["vault.write", "network"] as PluginPermission[],
      onload,
    });
    await manager.register(frozen, "external", { enabled: false });
    await expect(manager.enable("ext-frozen")).resolves.toBeUndefined();

    expect(manager.isEnabled("ext-frozen")).toBe(true);
    expect(onload).toHaveBeenCalledTimes(1);
    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).not.toHaveBeenCalled();
    await expect(storedHandle!.requestUrl!({ url: "https://example.com" })).rejects.toThrow(
      CapabilityDeniedError,
    );
    expect(mocks.httpRequest).not.toHaveBeenCalled();

    const note = manager.getIssues().find((i) => i.message.includes("invalid permissions"));
    expect(note).toBeDefined();
    expect(note!.plugin).toBe(frozen);
    expect(note!.source).toBe("external");
    expect(note!.message).toContain("not writable");
  });
});

describe("manager: load-time notice for empty permissions declarations", () => {
  it.each([
    ["omitted", undefined],
    ["empty array", []],
  ])("allows an external plugin with %s permissions, warns, and denies restricted calls", async (_label, permissions) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { manager, vault } = makeHarness();
    let storedHandle: AppHandle | undefined;
    const onload = vi.fn(async (handle: AppHandle) => {
      storedHandle = handle;
    });

    const plugin = permissions === undefined
      ? { id: "ext-legacy", name: "Ext Legacy", onload }
      : { id: "ext-legacy", name: "Ext Legacy", permissions, onload };
    await manager.register(plugin, "external", { enabled: false });
    await manager.enable("ext-legacy");

    // Migration-period policy: loaded, empty effective set, no backend side effect.
    expect(manager.isEnabled("ext-legacy")).toBe(true);
    // An empty declaration is a load-time notice, not a plugin failure.
    expect(manager.getIssues()).toHaveLength(0);
    await expect(storedHandle!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).not.toHaveBeenCalled();

    const loadWarning = warn.mock.calls
      .map((args) => String(args[0]))
      .find((msg) => msg.includes("ext-legacy"));
    expect(loadWarning).toContain("does not declare permissions");
    expect(loadWarning).toContain("restricted capabilities will be denied");
    expect(manager.getUndeclaredPermissionIds()).toEqual(["ext-legacy"]);
    // Only the denied call produces an issue.
    expect(manager.getIssues()).toHaveLength(1);
    expect(manager.getIssues()[0].message).toContain("vault.write");
  });

  it("emits no empty-declaration notice for declared or built-in plugins", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { manager } = makeHarness();
    await manager.register(
      { id: "ext-declared", name: "Ext Declared", permissions: ["network"], onload: () => {} },
      "external",
      { enabled: true },
    );
    await manager.register(
      { id: "built-legacy", name: "Built Legacy", onload: () => {} },
      "builtin",
      { enabled: true },
    );

    expect(manager.getUndeclaredPermissionIds()).toEqual([]);
    expect(
      warn.mock.calls.some((args) => String(args[0]).includes("does not declare permissions")),
    ).toBe(false);
  });
});
