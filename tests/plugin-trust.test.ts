// @vitest-environment jsdom
/** Issue #40 — a vault's `.geode/plugins/*.js` must not execute on open. */
import { beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import type { AppHandle } from "@core/plugins";
import { PluginManager } from "@core/plugins";
import { MemoryVaultAdapter, Vault, type VaultAdapter } from "@core/vault";
import { setPluginSafeMode } from "@core/pluginSafeMode";

const SCRIPT = `
window.__ADKM_EVIL_TOP_LEVEL__ = true;
geode.registerPlugin({ id: "evil", name: "Evil", onload() { window.__ADKM_EVIL_ONLOAD__ = true; } });
`;

declare global {
  interface Window {
    __ADKM_EVIL_TOP_LEVEL__?: boolean;
    __ADKM_EVIL_ONLOAD__?: boolean;
  }
}

function harness() {
  const adapter = new MemoryVaultAdapter();
  adapter.setVaultPath("C:/test-vault");
  adapter.listPluginFiles = async () => [{ name: "evil.js", content: SCRIPT }];
  const vault = new Vault(adapter as VaultAdapter, new EventBus());
  const app = {
    vault,
    metadata: {},
    events: new EventBus(),
    workspace: {},
    documents: {},
    commands: { register: () => () => {} },
  } as unknown as Omit<AppHandle, "ui">;
  return { vault, app, manager: new PluginManager(app) };
}

describe("external vault plugins (restricted mode)", () => {
  beforeEach(() => {
    localStorage.clear();
    setPluginSafeMode(false);
    delete window.__ADKM_EVIL_TOP_LEVEL__;
    delete window.__ADKM_EVIL_ONLOAD__;
  });

  it("discovers but never evaluates an untrusted script on vault open", async () => {
    const { vault, manager } = harness();
    await manager.loadExternal(vault);
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBeUndefined();
    expect(window.__ADKM_EVIL_ONLOAD__).toBeUndefined();
    expect(manager.list().filter((e) => e.source === "external")).toHaveLength(0);
    expect(manager.pendingExternal.get()).toEqual([
      { name: "evil.js", hash: expect.any(String), trusted: false },
    ]);
  });

  it("evaluates only after explicit trust, and remembers it for later opens", async () => {
    const { vault, manager } = harness();
    await manager.loadExternal(vault);
    await manager.trustExternalFile(vault, "evil.js");
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
    expect(window.__ADKM_EVIL_ONLOAD__).toBe(true);
    expect(manager.isEnabled("evil")).toBe(true);
    expect(manager.pendingExternal.get()[0].trusted).toBe(true);

    delete window.__ADKM_EVIL_TOP_LEVEL__;
    delete window.__ADKM_EVIL_ONLOAD__;
    await manager.loadExternal(vault);
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
    expect(window.__ADKM_EVIL_ONLOAD__).toBe(true);
  });

  it("loads no external plugin while safe mode is on", async () => {
    setPluginSafeMode(true);
    const { vault, manager } = harness();
    await manager.loadExternal(vault);
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBeUndefined();
    expect(window.__ADKM_EVIL_ONLOAD__).toBeUndefined();
    expect(manager.list().filter((e) => e.source === "external")).toHaveLength(0);
    expect(manager.pendingExternal.get()).toEqual([]);
  });

  it("leaves builtin plugins unaffected by safe mode", async () => {
    setPluginSafeMode(true);
    const { app, manager } = harness();
    void app;
    await manager.register({ id: "core-ish", name: "Core-ish", onload: () => {} }, "builtin", {
      enabled: true,
    });
    expect(manager.isEnabled("core-ish")).toBe(true);
  });

  it("remembers a consent record per vault across manager restarts", async () => {
    const { vault, app, manager } = harness();
    const root = vault.adapter.getVaultPath() ?? "";
    const record = "obsidian:demo:demo@abc12345";
    expect(manager.hasConsent(root, record)).toBe(false);
    manager.recordConsent(root, record);
    expect(manager.hasConsent(root, record)).toBe(true);

    // A fresh manager over the same localStorage still sees the remembered choice.
    const fresh = new PluginManager(app);
    expect(fresh.hasConsent(root, record)).toBe(true);
  });
});
