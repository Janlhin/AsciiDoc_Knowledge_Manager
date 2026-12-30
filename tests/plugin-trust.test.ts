// @vitest-environment jsdom
/** Issue #40 — a vault's `.geode/plugins/*.js` must not execute on open. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import type { AppHandle } from "@core/plugins";
import { hashPluginContent, PluginManager } from "@core/plugins";
import { MemoryVaultAdapter, Vault, type VaultAdapter } from "@core/vault";
import { setPluginSafeMode } from "@core/pluginSafeMode";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const SCRIPT = `
window.__ADKM_EVIL_TOP_LEVEL__ = true;
geode.registerPlugin({ id: "evil", name: "Evil", onload() { window.__ADKM_EVIL_ONLOAD__ = true; } });
`;

declare global {
  interface Window {
    __ADKM_EVIL_TOP_LEVEL__?: boolean;
    __ADKM_EVIL_ONLOAD__?: boolean;
    __ADKM_LOADED_IDS__?: string[];
  }
}

function batchScript(id: string): string {
  return `window.__ADKM_LOADED_IDS__ = [...(window.__ADKM_LOADED_IDS__ ?? []), "${id}"]; geode.registerPlugin({ id: "${id}", name: "${id}", onload() {} });`;
}

function harness(
  files: Array<{ name: string; content: string }> = [{ name: "evil.js", content: SCRIPT }],
) {
  const adapter = new MemoryVaultAdapter();
  adapter.getVaultPath = () => "C:/test-vault";
  adapter.listPluginFiles = async () => files;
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

function setTauri(enabled: boolean): void {
  const g = window as Record<string, unknown>;
  if (enabled) g.__TAURI_INTERNALS__ = {};
  else delete g.__TAURI_INTERNALS__;
}

function rememberLocalTrust(root: string, ids: string[]): void {
  localStorage.setItem(
    "geode.plugins.trusted.v1",
    JSON.stringify({ [root]: ids }),
  );
}

describe("external vault plugins (restricted mode)", () => {
  beforeEach(() => {
    localStorage.clear();
    setPluginSafeMode(false);
    setTauri(false);
    invoke.mockReset();
    delete window.__ADKM_EVIL_TOP_LEVEL__;
    delete window.__ADKM_EVIL_ONLOAD__;
    delete window.__ADKM_LOADED_IDS__;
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
    expect(invoke).not.toHaveBeenCalled();
  });

  it("evaluates only after explicit trust, and remembers it for later opens", async () => {
    const { vault, manager } = harness();
    await manager.loadExternal(vault);
    await manager.trustExternalFile(vault, "evil.js");
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
    expect(window.__ADKM_EVIL_ONLOAD__).toBe(true);
    expect(manager.isEnabled("evil")).toBe(true);
    expect(manager.pendingExternal.get()[0].trusted).toBe(true);
    expect(invoke).not.toHaveBeenCalled();

    delete window.__ADKM_EVIL_TOP_LEVEL__;
    delete window.__ADKM_EVIL_ONLOAD__;
    await manager.loadExternal(vault);
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
    expect(window.__ADKM_EVIL_ONLOAD__).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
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

  it("sends the content-bound name@hash identity to the backend trust prompt", async () => {
    setTauri(true);
    invoke.mockResolvedValue(true);
    const { vault, manager } = harness();
    await manager.trustExternalFile(vault, "evil.js");
    expect(invoke).toHaveBeenCalledWith("plugin_trust_prompt", {
      names: [`evil.js@${hashPluginContent(SCRIPT)}`],
    });
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
  });

  it("does not load a plugin when the backend declines its approval", async () => {
    setTauri(true);
    invoke.mockResolvedValue(false);
    const { vault, manager } = harness();
    await manager.loadExternal(vault);
    await manager.trustExternalFile(vault, "evil.js");
    expect(invoke).toHaveBeenCalledWith("plugin_trust_prompt", {
      names: [`evil.js@${hashPluginContent(SCRIPT)}`],
    });
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBeUndefined();
    expect(window.__ADKM_EVIL_ONLOAD__).toBeUndefined();
    expect(manager.list().filter((e) => e.source === "external")).toHaveLength(0);
    expect(manager.pendingExternal.get()[0].trusted).toBe(false);
  });

  it("confirms remembered localStorage trust with the backend before evaluation", async () => {
    setTauri(true);
    invoke.mockResolvedValue(true);
    const { vault, manager } = harness();
    rememberLocalTrust("C:/test-vault", [`evil.js@${hashPluginContent(SCRIPT)}`]);
    await manager.loadExternal(vault);
    expect(invoke).toHaveBeenCalledWith("plugin_trust_prompt", {
      names: [`evil.js@${hashPluginContent(SCRIPT)}`],
    });
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
    expect(window.__ADKM_EVIL_ONLOAD__).toBe(true);
  });

  it("refuses to evaluate a forged localStorage trust record when the backend denies it", async () => {
    setTauri(true);
    invoke.mockResolvedValue(false);
    const { vault, manager } = harness();
    rememberLocalTrust("C:/test-vault", [`evil.js@${hashPluginContent(SCRIPT)}`]);
    await manager.loadExternal(vault);
    expect(invoke).toHaveBeenCalledWith("plugin_trust_prompt", {
      names: [`evil.js@${hashPluginContent(SCRIPT)}`],
    });
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBeUndefined();
    expect(window.__ADKM_EVIL_ONLOAD__).toBeUndefined();
    expect(manager.pendingExternal.get()[0].trusted).toBe(false);
  });

  it("submits every trusted name@hash identity in order", async () => {
    setTauri(true);
    invoke.mockResolvedValue(true);
    const second = `geode.registerPlugin({ id: "good", name: "Good", onload() {} });`;
    const { vault, manager } = harness([
      { name: "evil.js", content: SCRIPT },
      { name: "good.js", content: second },
    ]);
    rememberLocalTrust("C:/test-vault", [
      `evil.js@${hashPluginContent(SCRIPT)}`,
      `good.js@${hashPluginContent(second)}`,
    ]);
    await manager.loadExternal(vault);
    expect(invoke).toHaveBeenCalledWith("plugin_trust_prompt", {
      names: [
        `evil.js@${hashPluginContent(SCRIPT)}`,
        `good.js@${hashPluginContent(second)}`,
      ],
    });
    expect(window.__ADKM_EVIL_TOP_LEVEL__).toBe(true);
    expect(manager.isEnabled("good")).toBe(true);
  });

  it("keeps approved batches trusted when a later batch is declined", async () => {
    setTauri(true);
    const files = Array.from({ length: 6 }, (_, i) => ({
      name: `p${i + 1}.js`,
      content: batchScript(`p${i + 1}`),
    }));
    const ids = files.map((f) => `${f.name}@${hashPluginContent(f.content)}`);
    invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const { vault, manager } = harness(files);
    rememberLocalTrust("C:/test-vault", ids);
    await manager.loadExternal(vault);

    expect(invoke.mock.calls).toEqual([
      ["plugin_trust_prompt", { names: ids.slice(0, 5) }],
      ["plugin_trust_prompt", { names: ids.slice(5) }],
    ]);
    expect(window.__ADKM_LOADED_IDS__).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(manager.pendingExternal.get().map((p) => p.trusted)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });
});
