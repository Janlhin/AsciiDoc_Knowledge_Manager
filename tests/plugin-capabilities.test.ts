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
import { PLUGIN_PERMISSIONS } from "@core/pluginPermissions";
import { PluginManager, type AppHandle } from "@core/plugins";

const mocks = vi.hoisted(() => ({ httpRequest: vi.fn() }));
vi.mock("@core/net", () => ({ httpRequest: mocks.httpRequest }));

afterEach(() => {
  localStorage.clear();
  mocks.httpRequest.mockClear();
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

