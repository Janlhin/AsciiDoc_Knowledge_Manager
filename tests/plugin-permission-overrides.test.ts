// @vitest-environment jsdom
/**
 * Issue #403 — runtime permission downgrade for external plugins, plus the
 * versioned consent record that carries the user's revocation overrides.
 *
 * Behaviour covered here:
 *
 * 1. Revocations narrow the effective capability set; they can never widen it,
 *    and legacy tiers (builtin / obsidian) stay unrestricted.
 * 2. The capability gate re-reads dynamic revocations on every check, so a
 *    revocation takes effect immediately without disabling the plugin, and
 *    reports whether the capability was `revoked` or `undeclared`.
 * 3. The manager exposes revoke / restore / reset per external plugin; a
 *    revoked capability makes the plugin's call fail while the plugin stays
 *    enabled, and the denial is recorded in the audit log.
 * 4. Consent records gain the permission-override field with version
 *    compatibility: legacy v1 string arrays stay readable, v2 records are
 *    written under their own versioned key, and malformed/unknown payloads
 *    never throw.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilityDeniedError,
  createCapabilityGate,
  deriveEffectivePermissions,
  isCapabilityAllowed,
} from "@core/pluginCapabilities";
import {
  LEGACY_CONSENT_KEY,
  CONSENT_STORE_KEY,
  CONSENT_STORE_VERSION,
  getConsentRecord,
  rememberConsentRecord,
  setConsentRevokedPermissions,
} from "@core/pluginConsent";
import { clearPluginDenialLog, pluginDenialLog } from "@core/pluginDenialLog";
import {
  normalizeRevokedPermissions,
  PLUGIN_PERMISSIONS,
  REVOCABLE_PLUGIN_PERMISSIONS,
  type PluginPermission,
} from "@core/pluginPermissions";
import { PluginManager, type AppHandle } from "@core/plugins";

const mocks = vi.hoisted(() => ({ httpRequest: vi.fn() }));
vi.mock("@core/net", () => ({ httpRequest: mocks.httpRequest }));

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function installClipboard(writeText: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
}

beforeEach(() => {
  localStorage.clear();
  mocks.httpRequest.mockReset();
  mocks.httpRequest.mockResolvedValue({ status: 200, headers: {}, bodyBase64: "" });
  clearPluginDenialLog();
});

afterEach(() => {
  clearPluginDenialLog();
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
  localStorage.clear();
  vi.restoreAllMocks();
});

function makeHarness() {
  const clipboardWriteText = vi.fn(async () => {});
  installClipboard(clipboardWriteText);
  const vault = {
    read: vi.fn(async () => "content"),
    modify: vi.fn(async () => {}),
    create: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    adapter: { getVaultPath: () => "C:/override-vault" },
  };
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
  return { manager, vault, clipboardWriteText, app };
}

function captureHandle() {
  const ref: { current?: AppHandle } = {};
  return {
    ref,
    onload: (handle: AppHandle) => {
      ref.current = handle;
    },
  };
}

describe("effective capability derivation with user revocations", () => {
  it("narrows the external effective set and never widens it", () => {
    expect([
      ...deriveEffectivePermissions("external", ["vault.write", "network", "clipboard"], ["network"]),
    ]).toEqual(["vault.write", "clipboard"]);
    // revoking an undeclared capability cannot change anything
    expect([...deriveEffectivePermissions("external", ["network"], ["vault.write"])]).toEqual(["network"]);
    expect([...deriveEffectivePermissions("external", [], ["network"])]).toEqual([]);
    expect([...deriveEffectivePermissions("external", ["network"], ["shell" as never])]).toEqual(["network"]);
    expect(isCapabilityAllowed("external", ["vault.write", "network"], "network", ["network"])).toBe(false);
    expect(isCapabilityAllowed("external", ["vault.write", "network"], "vault.write", ["network"])).toBe(true);
  });

  it("keeps legacy tiers unrestricted regardless of revocations", () => {
    for (const source of ["builtin", "obsidian"] as const) {
      expect([...deriveEffectivePermissions(source, [], ["vault.write", "network"])]).toEqual([
        ...PLUGIN_PERMISSIONS,
      ]);
      expect(isCapabilityAllowed(source, undefined, "network", ["network"])).toBe(true);
    }
  });
});

describe("capability gate with dynamic revocations", () => {
  it("re-reads revocations on every check and reports the denial reason", () => {
    let revoked: PluginPermission[] = [];
    const onDenied = vi.fn();
    const gate = createCapabilityGate(
      { id: "ext-dyn", source: "external", permissions: ["network"], revoked: () => revoked },
      onDenied,
    );
    gate.check("network");
    expect([...gate.effective]).toEqual(["network"]);

    revoked = ["network"];
    expect([...gate.effective]).toEqual([]);
    expect(() => gate.check("network")).toThrow(CapabilityDeniedError);
    const revokedErr = vi.mocked(onDenied).mock.calls[0][0] as CapabilityDeniedError;
    expect(revokedErr.pluginId).toBe("ext-dyn");
    expect(revokedErr.permission).toBe("network");
    expect(revokedErr.reason).toBe("revoked");

    // An undeclared capability stays `undeclared` even when listed as revoked.
    expect(() => gate.check("vault.write")).toThrow(CapabilityDeniedError);
    expect((vi.mocked(onDenied).mock.calls[1][0] as CapabilityDeniedError).reason).toBe("undeclared");
  });

  it("accepts a plain revocation snapshot as well", () => {
    const gate = createCapabilityGate({
      id: "ext-snap",
      source: "external",
      permissions: ["network", "clipboard"],
      revoked: ["clipboard"],
    });
    gate.check("network");
    expect(() => gate.check("clipboard")).toThrow(CapabilityDeniedError);
  });

  it("fails closed when the revocation callback throws", () => {
    const onDenied = vi.fn();
    const gate = createCapabilityGate(
      {
        id: "ext-broken-override",
        source: "external",
        permissions: ["network", "vault.write"],
        revoked: () => {
          throw new Error("override source unavailable");
        },
      },
      onDenied,
    );
    // A throwing callback resolves to every recognized capability revoked.
    expect(
      deriveEffectivePermissions("external", ["network", "vault.write"], PLUGIN_PERMISSIONS).size,
    ).toBe(0);
    expect(gate.effective.size).toBe(0);
    expect(() => gate.check("network")).toThrow(CapabilityDeniedError);
    expect((onDenied.mock.calls[0][0] as CapabilityDeniedError).reason).toBe("revoked");
  });
});

describe("manager: runtime downgrade", () => {
  it("revoking vault.write blocks the gated write while the plugin stays enabled", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { manager, vault } = makeHarness();
    const { ref, onload } = captureHandle();
    manager.recordConsent("C:/override-vault", "plugin:ext-rw");
    await manager.register(
      {
        id: "ext-rw",
        name: "Ext RW",
        permissions: ["vault.write", "network", "clipboard"],
        onload,
      },
      "external",
      { enabled: true },
    );

    await ref.current!.vault.modify("a.md", "x");
    expect(vault.modify).toHaveBeenCalledTimes(1);

    manager.revokePluginPermission("ext-rw", "vault.write");
    expect(manager.isEnabled("ext-rw")).toBe(true);
    expect(manager.getRevokedPermissions("ext-rw")).toEqual(["vault.write"]);
    expect(manager.getPermissionState("ext-rw")).toEqual({
      declared: ["vault.write", "network", "clipboard"],
      effective: ["network", "clipboard"],
      revoked: ["vault.write"],
    });

    await expect(ref.current!.vault.modify("a.md", "y")).rejects.toThrow(CapabilityDeniedError);
    expect(vault.modify).toHaveBeenCalledTimes(1);
    expect(manager.isEnabled("ext-rw")).toBe(true);

    // untouched capabilities keep working
    await ref.current!.requestUrl!({ url: "https://example.com" });
    expect(mocks.httpRequest).toHaveBeenCalledWith({ url: "https://example.com" });

    // the denial is recorded with plugin, capability, reason and timestamp
    const entries = pluginDenialLog.get();
    const last = entries[entries.length - 1];
    expect(last).toMatchObject({
      pluginId: "ext-rw",
      pluginName: "Ext RW",
      source: "external",
      permission: "vault.write",
      reason: "revoked",
    });
    expect(typeof last.at).toBe("number");
    expect(Math.abs(Date.now() - last.at)).toBeLessThan(5000);

    // lastError still surfaces on the issue surface (single latest issue)
    expect(manager.getIssues()).toHaveLength(1);
    expect(manager.getIssues()[0].message).toContain("vault.write");
    expect(error).toHaveBeenCalled();
  });

  it("revoking network and clipboard makes those managed calls fail", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { manager, clipboardWriteText } = makeHarness();
    const { ref, onload } = captureHandle();
    manager.recordConsent("C:/override-vault", "plugin:ext-net");
    await manager.register(
      {
        id: "ext-net",
        name: "Ext Net",
        permissions: ["network", "clipboard"],
        onload,
      },
      "external",
      { enabled: true },
    );

    await ref.current!.clipboard!.writeText("hello");
    expect(clipboardWriteText).toHaveBeenCalledWith("hello");
    await ref.current!.requestUrl!({ url: "https://example.com" });
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1);

    manager.revokePluginPermission("ext-net", "network");
    manager.revokePluginPermission("ext-net", "clipboard");
    expect(manager.isEnabled("ext-net")).toBe(true);
    expect(manager.getRevokedPermissions("ext-net")).toEqual(["network", "clipboard"]);

    await expect(ref.current!.requestUrl!({ url: "https://example.com" })).rejects.toThrow(
      CapabilityDeniedError,
    );
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1);
    await expect(ref.current!.clipboard!.writeText("hello")).rejects.toThrow(CapabilityDeniedError);
    expect(clipboardWriteText).toHaveBeenCalledTimes(1);

    const entries = pluginDenialLog.get();
    expect(entries.map((e) => [e.permission, e.reason])).toEqual([
      ["network", "revoked"],
      ["clipboard", "revoked"],
    ]);
  });

  it("restores one capability and resets all revocations for a plugin", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { manager, vault } = makeHarness();
    const { ref, onload } = captureHandle();
    manager.recordConsent("C:/override-vault", "plugin:ext-reset");
    await manager.register(
      { id: "ext-reset", name: "Ext Reset", permissions: ["vault.write", "network"], onload },
      "external",
      { enabled: true },
    );

    manager.revokePluginPermission("ext-reset", "vault.write");
    manager.revokePluginPermission("ext-reset", "network");
    await expect(ref.current!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);

    manager.restorePluginPermission("ext-reset", "vault.write");
    expect(manager.getRevokedPermissions("ext-reset")).toEqual(["network"]);
    await ref.current!.vault.modify("a.md", "x");
    expect(vault.modify).toHaveBeenCalledTimes(1);

    manager.revokePluginPermission("ext-reset", "vault.write");
    manager.resetPluginPermissions("ext-reset");
    expect(manager.getRevokedPermissions("ext-reset")).toEqual([]);
    await ref.current!.vault.modify("a.md", "y");
    await ref.current!.requestUrl!({ url: "https://example.com" });
    expect(vault.modify).toHaveBeenCalledTimes(2);
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1);
  });

  it("reports an undeclared capability as undeclared even when listed as revoked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { manager } = makeHarness();
    const { ref, onload } = captureHandle();
    manager.recordConsent("C:/override-vault", "plugin:ext-narrow");
    await manager.register(
      { id: "ext-narrow", name: "Ext Narrow", permissions: ["network"], onload },
      "external",
      { enabled: true },
    );

    // vault.write was never declared: revoking it is harmless and the denial
    // must not be mislabelled as a user revocation.
    manager.revokePluginPermission("ext-narrow", "vault.write");
    await expect(ref.current!.vault.modify("a.md", "x")).rejects.toThrow(CapabilityDeniedError);
    const entry = pluginDenialLog.get().at(-1);
    expect(entry).toMatchObject({ permission: "vault.write", reason: "undeclared" });
  });

  it("never applies revocations to built-in or obsidian records", async () => {
    const { manager, vault } = makeHarness();
    const { ref, onload } = captureHandle();
    await manager.register(
      { id: "built-ro", name: "Built RO", permissions: [], onload },
      "builtin",
      { enabled: true },
    );

    manager.revokePluginPermission("built-ro", "vault.write");
    manager.resetPluginPermissions("built-ro");
    expect(manager.getRevokedPermissions("built-ro")).toEqual([]);
    await ref.current!.vault.modify("a.md", "x");
    expect(vault.modify).toHaveBeenCalledWith("a.md", "x");
    expect(manager.getPermissionState("built-ro").effective).toEqual([...PLUGIN_PERMISSIONS]);
  });

  it("persists revocations on the consent record across manager restarts", async () => {
    const { manager, app } = makeHarness();
    const consentId = "persist.js@cafebabe";
    manager.recordConsent("C:/override-vault", consentId);
    await manager.register(
      { id: "ext-persist", name: "Ext Persist", permissions: ["network", "vault.write"], onload: () => {} },
      "external",
      { enabled: false, consentId },
    );
    manager.revokePluginPermission("ext-persist", "network");

    expect(getConsentRecord("C:/override-vault", consentId)).toEqual({
      id: consentId,
      revokedPermissions: ["network"],
    });
    expect(localStorage.getItem(LEGACY_CONSENT_KEY)).toBeNull();

    const fresh = new PluginManager(app);
    const { ref, onload } = captureHandle();
    await fresh.register(
      { id: "ext-persist", name: "Ext Persist", permissions: ["network", "vault.write"], onload },
      "external",
      { enabled: true, consentId },
    );
    expect(fresh.getRevokedPermissions("ext-persist")).toEqual(["network"]);
    await expect(ref.current!.requestUrl!({ url: "https://example.com" })).rejects.toThrow(
      CapabilityDeniedError,
    );
    expect(mocks.httpRequest).not.toHaveBeenCalled();
  });

  it("propagates runtime revocations to a sandboxed external host", () => {
    const { manager } = makeHarness();
    let revoked: PluginPermission[] = [];
    const host = manager.loadSandboxedExternal(
      {
        id: "ext-sb",
        name: "sb.js",
        content: "geode.call('requestUrl', { url: 'https://example.com' });",
        permissions: ["network", "clipboard"],
      },
      { getRevokedPermissions: () => revoked },
    );
    expect(host.effective).toEqual(new Set(["network", "clipboard"]));
    revoked = ["network"];
    expect(host.effective).toEqual(new Set(["clipboard"]));
    host.dispose();
  });

  it("falls back to a stable plugin:<id> consent record when no consentId is given", async () => {
    const { manager, app } = makeHarness();
    manager.recordConsent("C:/override-vault", "plugin:ext-direct");
    await manager.register(
      { id: "ext-direct", name: "Ext Direct", permissions: ["network"], onload: () => {} },
      "external",
      { enabled: false },
    );
    manager.revokePluginPermission("ext-direct", "network");
    expect(getConsentRecord("C:/override-vault", "plugin:ext-direct")).toEqual({
      id: "plugin:ext-direct",
      revokedPermissions: ["network"],
    });

    const fresh = new PluginManager(app);
    await fresh.register(
      { id: "ext-direct", name: "Ext Direct", permissions: ["network"], onload: () => {} },
      "external",
      { enabled: false },
    );
    expect(fresh.getRevokedPermissions("ext-direct")).toEqual(["network"]);
  });
});

describe("consent records: permission overrides with version compatibility", () => {
  const root = "C:/vault-a";

  it("keeps reading legacy v1 string records", () => {
    localStorage.setItem(LEGACY_CONSENT_KEY, JSON.stringify({ [root]: ["legacy.js@hash1"] }));
    expect(getConsentRecord(root, "legacy.js@hash1")).toEqual({ id: "legacy.js@hash1" });
    expect(getConsentRecord(root, "missing.js@hash")).toBeUndefined();
    expect(getConsentRecord("C:/other", "legacy.js@hash1")).toBeUndefined();
  });

  it("writes versioned v2 records with the override field and leaves v1 untouched", () => {
    const legacyRaw = JSON.stringify({ [root]: ["legacy.js@hash1"] });
    localStorage.setItem(LEGACY_CONSENT_KEY, legacyRaw);

    rememberConsentRecord(root, "new.js@hash2");
    setConsentRevokedPermissions(root, "new.js@hash2", ["network", "network"]);
    const stored = JSON.parse(localStorage.getItem(CONSENT_STORE_KEY) ?? "{}") as {
      version?: number;
      vaults?: Record<string, unknown>;
    };
    expect(stored.version).toBe(CONSENT_STORE_VERSION);
    expect(stored.vaults?.[root]).toEqual([
      { id: "new.js@hash2", revokedPermissions: ["network"] },
    ]);
    expect(localStorage.getItem(LEGACY_CONSENT_KEY)).toBe(legacyRaw);
    expect(getConsentRecord(root, "new.js@hash2")).toEqual({
      id: "new.js@hash2",
      revokedPermissions: ["network"],
    });
    expect(getConsentRecord(root, "legacy.js@hash1")).toEqual({ id: "legacy.js@hash1" });
  });

  it("lets a v2 record override a legacy v1 entry with the same id", () => {
    localStorage.setItem(LEGACY_CONSENT_KEY, JSON.stringify({ [root]: ["dup.js@h"] }));
    setConsentRevokedPermissions(root, "dup.js@h", ["clipboard"]);
    expect(getConsentRecord(root, "dup.js@h")).toEqual({
      id: "dup.js@h",
      revokedPermissions: ["clipboard"],
    });
  });

  it("remembering consent again never clobbers an existing permission override", () => {
    rememberConsentRecord(root, "p.js@h");
    setConsentRevokedPermissions(root, "p.js@h", ["vault.write"]);
    rememberConsentRecord(root, "p.js@h");
    expect(getConsentRecord(root, "p.js@h")?.revokedPermissions).toEqual(["vault.write"]);
  });

  it("drops non-revocable and unknown values when writing", () => {
    rememberConsentRecord(root, "p.js@h");
    setConsentRevokedPermissions(root, "p.js@h", ["vault.read", "shell", "network"] as never);
    expect(getConsentRecord(root, "p.js@h")?.revokedPermissions).toEqual(["network"]);
  });

  it("clears the override field when every revocation is restored", () => {
    rememberConsentRecord(root, "p.js@h");
    setConsentRevokedPermissions(root, "p.js@h", ["network"]);
    setConsentRevokedPermissions(root, "p.js@h", []);
    expect(getConsentRecord(root, "p.js@h")).toEqual({ id: "p.js@h" });
  });

  it("CR-003: never creates a consent record when setting overrides on an unknown id", () => {
    setConsentRevokedPermissions(root, "untrusted.js@h", ["network"]);
    expect(getConsentRecord(root, "untrusted.js@h")).toBeUndefined();
    expect(localStorage.getItem(CONSENT_STORE_KEY)).toBeNull();
    expect(localStorage.getItem(LEGACY_CONSENT_KEY)).toBeNull();

    // an existing store for other records / vaults is left byte-for-byte intact
    rememberConsentRecord(root, "trusted.js@h");
    const before = localStorage.getItem(CONSENT_STORE_KEY);
    setConsentRevokedPermissions(root, "untrusted.js@h", ["network", "clipboard"]);
    setConsentRevokedPermissions("C:/other", "untrusted.js@h", ["vault.write"]);
    expect(localStorage.getItem(CONSENT_STORE_KEY)).toBe(before);
    expect(getConsentRecord(root, "untrusted.js@h")).toBeUndefined();
  });

  it("CR-003: revoking permissions on an untrusted external plugin cannot elevate trust", async () => {
    const { manager, app } = makeHarness();
    const { ref, onload } = captureHandle();
    const consentId = "plugin:untrusted-ext";
    await manager.register(
      { id: "untrusted-ext", name: "Untrusted Ext", permissions: ["network"], onload },
      "external",
      { enabled: true },
    );
    expect(manager.hasConsent("C:/override-vault", consentId)).toBe(false);
    expect(manager.hasPluginConsent("untrusted-ext")).toBe(false);
    expect(localStorage.getItem(CONSENT_STORE_KEY)).toBeNull();

    manager.revokePluginPermission("untrusted-ext", "network");
    manager.restorePluginPermission("untrusted-ext", "network");
    manager.resetPluginPermissions("untrusted-ext");

    expect(manager.hasConsent("C:/override-vault", consentId)).toBe(false);
    expect(manager.hasPluginConsent("untrusted-ext")).toBe(false);
    expect(getConsentRecord("C:/override-vault", consentId)).toBeUndefined();
    expect(localStorage.getItem(CONSENT_STORE_KEY)).toBeNull();
    expect(manager.getRevokedPermissions("untrusted-ext")).toEqual([]);
    // declared capability is still usable (nothing was granted or elevated)
    await expect(ref.current!.requestUrl!({ url: "https://example.com" })).resolves.toBeDefined();
    expect(mocks.httpRequest).toHaveBeenCalledTimes(1);

    // once trust is granted through the proper consent API, overrides work again
    manager.recordConsent("C:/override-vault", consentId);
    expect(manager.hasPluginConsent("untrusted-ext")).toBe(true);
    manager.revokePluginPermission("untrusted-ext", "network");
    expect(manager.getRevokedPermissions("untrusted-ext")).toEqual(["network"]);
    expect(getConsentRecord("C:/override-vault", consentId)).toEqual({
      id: consentId,
      revokedPermissions: ["network"],
    });
    const fresh = new PluginManager(app);
    expect(fresh.hasConsent("C:/override-vault", consentId)).toBe(true);
  });

  it("ignores corrupted or unknown-version v2 payloads and still reads legacy v1", () => {
    localStorage.setItem(LEGACY_CONSENT_KEY, JSON.stringify({ [root]: ["legacy.js@h"] }));
    localStorage.setItem(CONSENT_STORE_KEY, "{not-json");
    expect(getConsentRecord(root, "legacy.js@h")).toEqual({ id: "legacy.js@h" });

    localStorage.setItem(
      CONSENT_STORE_KEY,
      JSON.stringify({ version: 99, vaults: { [root]: [{ id: "future.js@h" }] } }),
    );
    expect(getConsentRecord(root, "future.js@h")).toBeUndefined();
    expect(getConsentRecord(root, "legacy.js@h")).toEqual({ id: "legacy.js@h" });

    localStorage.setItem(
      CONSENT_STORE_KEY,
      JSON.stringify({
        version: CONSENT_STORE_VERSION,
        vaults: { [root]: [{ id: 42 }, { id: "" }, { id: "ok.js@h", revokedPermissions: ["shell", "network"] }] },
      }),
    );
    expect(getConsentRecord(root, "ok.js@h")).toEqual({ id: "ok.js@h", revokedPermissions: ["network"] });
  });

  it("normalizes revocable values and exposes the canonical set", () => {
    expect([...REVOCABLE_PLUGIN_PERMISSIONS]).toEqual(["network", "clipboard", "vault.write"]);
    expect(normalizeRevokedPermissions(["vault.write", "shell", "network", 42, "network"])).toEqual([
      "network",
      "vault.write",
    ]);
    expect(normalizeRevokedPermissions("network")).toEqual([]);
    expect(normalizeRevokedPermissions(undefined)).toEqual([]);
  });

  it("keeps manager trust/consent API compatible across v1 and v2", () => {
    const { manager } = makeHarness();
    const legacyRaw = JSON.stringify({ "C:/override-vault": ["old.js@h"] });
    localStorage.setItem(LEGACY_CONSENT_KEY, legacyRaw);
    expect(manager.hasConsent("C:/override-vault", "old.js@h")).toBe(true);
    expect(manager.hasConsent("C:/override-vault", "unknown.js@h")).toBe(false);

    manager.recordConsent("C:/override-vault", "obsidian:demo:demo@h2");
    expect(manager.hasConsent("C:/override-vault", "obsidian:demo:demo@h2")).toBe(true);
    expect(localStorage.getItem(LEGACY_CONSENT_KEY)).toBe(legacyRaw);
    // a fresh manager over the same storage sees both generations
    const fresh = new PluginManager(
      { vault: { adapter: { getVaultPath: () => "C:/override-vault" } } } as unknown as Omit<AppHandle, "ui">,
    );
    expect(fresh.hasConsent("C:/override-vault", "old.js@h")).toBe(true);
    expect(fresh.hasConsent("C:/override-vault", "obsidian:demo:demo@h2")).toBe(true);
  });
});
