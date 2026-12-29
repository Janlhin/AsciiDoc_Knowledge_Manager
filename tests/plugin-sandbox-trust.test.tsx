// @vitest-environment jsdom
/**
 * Trusted external plugins that opt into isolated execution.
 *
 * Covers manifest recognition, trust/consent gating, host-realm non-evaluation,
 * capability enforcement, lifecycle/dispose mapping and settings UI labels.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppContext } from "@app/AppContext";
import { setLocale } from "@core/i18n";
import { EventBus } from "@core/events";
import {
  isSandboxManifest,
  parseExternalPluginManifest,
  PluginManager,
  type AppHandle,
} from "@core/plugins";
import { SandboxHost, SANDBOX_MESSAGE_TYPE, type SandboxEnvelope } from "@core/pluginSandbox";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault, type VaultAdapter } from "@core/vault";
import { setPluginSafeMode } from "@core/pluginSafeMode";
import { builtinDefaultEnabledMap } from "@features/settings/corePluginRows";
import { SettingsModal } from "@features/settings/SettingsModal";
import { clearSettingsSection, requestSettingsSection } from "@core/settingsNav";

declare global {
  interface Window {
    __HOST_REALM_EVAL__?: boolean;
  }
}

const mocks = vi.hoisted(() => ({ httpRequest: vi.fn() }));
vi.mock("@core/net", () => ({ httpRequest: mocks.httpRequest }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function sandboxScript(manifest: Record<string, unknown>, body = ""): string {
  return `/* adkm-plugin-manifest\n${JSON.stringify(manifest)}\n*/\n${body}`;
}

function harness(files: Array<{ name: string; content: string }>) {
  const adapter = new MemoryVaultAdapter();
  adapter.setVaultPath("C:/test-vault");
  adapter.listPluginFiles = async () => files;
  const vault = new Vault(adapter as VaultAdapter, new EventBus());
  const read = vi.spyOn(vault, "read").mockImplementation(async (path) => `content:${path}`);
  const modify = vi.spyOn(vault, "modify").mockResolvedValue(undefined);
  const app = {
    vault,
    metadata: {},
    events: new EventBus(),
    workspace: {},
    documents: {},
    commands: { register: () => () => {} },
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  return { manager, vault, app, read, modify, adapter };
}

function channelOf(iframe: HTMLIFrameElement): string {
  const srcdoc = iframe.getAttribute("srcdoc") ?? "";
  const match = /var CHANNEL = ("[^"]+");/.exec(srcdoc);
  if (!match) throw new Error("missing channel in sandbox document");
  return JSON.parse(match[1]) as string;
}

/** Dispatch a guest-originated request into the live host listener. */
async function sendGuestRequest(
  iframe: HTMLIFrameElement,
  id: string,
  method: string,
  params?: unknown,
): Promise<SandboxEnvelope[]> {
  const child = iframe.contentWindow;
  if (!child) throw new Error("iframe has no contentWindow");
  const outgoing: SandboxEnvelope[] = [];
  vi.spyOn(child, "postMessage").mockImplementation(((data: unknown) => {
    outgoing.push(data as SandboxEnvelope);
  }) as typeof child.postMessage);
  const envelope: SandboxEnvelope = {
    type: SANDBOX_MESSAGE_TYPE,
    channel: channelOf(iframe),
    id,
    direction: "request",
    method,
    params,
  };
  window.dispatchEvent(new MessageEvent("message", { origin: "null", source: child, data: envelope }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return outgoing;
}

const originalStart = SandboxHost.prototype.start;
const activeHosts: SandboxHost[] = [];

beforeEach(() => {
  localStorage.clear();
  setPluginSafeMode(false);
  delete window.__HOST_REALM_EVAL__;
  setLocale("en");
  document.body.innerHTML = "";
  vi.spyOn(SandboxHost.prototype, "start").mockImplementation(function (this: SandboxHost) {
    activeHosts.push(this);
    originalStart.call(this);
  });
});

afterEach(() => {
  for (const host of activeHosts.splice(0)) host.dispose();
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.innerHTML = "";
  clearSettingsSection();
});

describe("manifest recognition", () => {
  it("recognizes a leading JSON manifest comment and requires strict boolean true", () => {
    const withTag = `/* adkm-plugin-manifest\n{"id":"a","sandbox":true}\n*/\nconsole.log(1);`;
    expect(parseExternalPluginManifest(withTag)).toMatchObject({ id: "a", sandbox: true });
    expect(isSandboxManifest(parseExternalPluginManifest(withTag))).toBe(true);

    const plainComment = `/* {"sandbox": true} */\nconsole.log(1);`;
    expect(isSandboxManifest(parseExternalPluginManifest(plainComment))).toBe(true);

    for (const value of [false, "true", 1, null, ["true"]]) {
      const source = `/* adkm-plugin-manifest\n${JSON.stringify({ sandbox: value })}\n*/\n`;
      expect(isSandboxManifest(parseExternalPluginManifest(source))).toBe(false);
    }
    expect(parseExternalPluginManifest("console.log('hello');")).toBeNull();
    expect(parseExternalPluginManifest("/* not json */\nconsole.log(1);")).toBeNull();
    expect(isSandboxManifest({ sandbox: true })).toBe(true);
  });
});

describe("trust/consent routing", () => {
  const body = (id: string) =>
    `window.__HOST_REALM_EVAL__ = true; geode.registerPlugin({ id: ${JSON.stringify(id)}, name: "Plain", onload() {} });`;

  it("does not execute or mount anything before trust is granted", async () => {
    const file = {
      name: "iso.js",
      content: sandboxScript({ id: "iso", name: "ISO", sandbox: true }, body("iso")),
    };
    const { manager, vault } = harness([file]);
    await manager.loadExternal(vault);
    expect(manager.pendingExternal.get()).toEqual([
      { name: "iso.js", hash: expect.any(String), trusted: false },
    ]);
    expect(manager.list()).toEqual([]);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(window.__HOST_REALM_EVAL__).toBeUndefined();
  });

  it("routes a sandbox:true file into an iframe without evaluating it in the host realm", async () => {
    const file = {
      name: "iso.js",
      content: sandboxScript(
        { id: "iso-demo", name: "Isolated Demo", version: "1.0.0", permissions: ["vault.read"], sandbox: true },
        body("iso-demo"),
      ),
    };
    const { manager, vault } = harness([file]);
    await manager.loadExternal(vault);
    await manager.trustExternalFile(vault, "iso.js");
    expect(window.__HOST_REALM_EVAL__).toBeUndefined();
    const iframes = document.querySelectorAll("iframe");
    expect(iframes).toHaveLength(1);
    expect(iframes[0].getAttribute("sandbox")).toBe("allow-scripts");
    const srcdoc = iframes[0].getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("__HOST_REALM_EVAL__");
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("Object.freeze({ call: call })");
    expect(manager.list()).toEqual([
      expect.objectContaining({
        enabled: true,
        source: "external",
        sandboxed: true,
        plugin: expect.objectContaining({ id: "iso-demo", name: "Isolated Demo" }),
      }),
    ]);
    expect(manager.pendingExternal.get()[0].trusted).toBe(true);
  });

  it.each([
    ["omitted", { id: "plain", name: "Plain" }],
    ["false", { id: "plain-false", name: "Plain", sandbox: false }],
    ["string", { id: "plain-string", name: "Plain", sandbox: "true" }],
    ["number", { id: "plain-number", name: "Plain", sandbox: 1 }],
  ])("keeps the in-process path when sandbox is %s", async (_label, manifest) => {
    const file = { name: `${_label}.js`, content: sandboxScript(manifest, body(String(manifest.id))) };
    const { manager, vault } = harness([file]);
    await manager.trustExternalFile(vault, file.name);
    expect(window.__HOST_REALM_EVAL__).toBe(true);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(manager.isEnabled(String(manifest.id))).toBe(true);
    expect(manager.list()[0].sandboxed).toBe(false);
  });
});

describe("lifecycle mapping", () => {
  function sandboxHarness() {
    const file = {
      name: "iso.js",
      content: sandboxScript({ id: "iso-life", name: "ISO", permissions: ["vault.read"], sandbox: true }),
    };
    return harness([file]);
  }

  it("creates one host on enable and disposes it on disable without duplicate loads", async () => {
    const { manager, vault } = sandboxHarness();
    const dispose = vi.spyOn(SandboxHost.prototype, "dispose");
    await manager.trustExternalFile(vault, "iso.js");
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(dispose).not.toHaveBeenCalled();

    await Promise.all([manager.enable("iso-life"), manager.enable("iso-life")]);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(dispose).not.toHaveBeenCalled();

    manager.disable("iso-life");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(manager.isEnabled("iso-life")).toBe(false);

    await manager.enable("iso-life");
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(manager.isEnabled("iso-life")).toBe(true);
  });

  it("disposes the host on uninstall and keeps the plugin disabled", async () => {
    const { manager, vault } = sandboxHarness();
    const dispose = vi.spyOn(SandboxHost.prototype, "dispose");
    await manager.trustExternalFile(vault, "iso.js");
    await manager.uninstall("iso-life");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(manager.list()).toEqual([]);
    expect(JSON.parse(localStorage.getItem("geode.plugins.enabled.v1") ?? "{}")["iso-life"]).toBe(false);
  });

  it("disposes old iframe hosts on reload without leaking instances", async () => {
    const { manager, vault } = sandboxHarness();
    const dispose = vi.spyOn(SandboxHost.prototype, "dispose");
    await manager.trustExternalFile(vault, "iso.js");
    await manager.loadExternal(vault);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    await manager.loadExternal(vault);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
  });
});

describe("capability enforcement for isolated plugins", () => {
  it("records a restricted warning for empty declarations and denies undeclared calls", async () => {
    const file = {
      name: "empty.js",
      content: sandboxScript({ id: "iso-empty", name: "ISO Empty", sandbox: true }),
    };
    const { manager, vault, modify } = harness([file]);
    await manager.trustExternalFile(vault, "empty.js");
    const iframe = document.querySelector("iframe");
    if (!iframe) throw new Error("missing iframe");
    expect(manager.getIssues().some((i) => /none declared/i.test(i.message) && /restricted/i.test(i.message))).toBe(true);

    const responses = await sendGuestRequest(iframe, "g:1", "vault.write", { path: "a.md", content: "x" });
    expect(modify).not.toHaveBeenCalled();
    expect(responses[0]).toMatchObject({ ok: false, error: { name: "CapabilityDeniedError" } });
    expect(manager.getIssues().some((i) => /vault\.write/i.test(i.message))).toBe(true);
  });

  it("allows declared capabilities, drops unknown entries and refuses other calls", async () => {
    const file = {
      name: "reader.js",
      content: sandboxScript(
        { id: "iso-reader", name: "ISO Reader", permissions: ["vault.read", "shell"], sandbox: true },
      ),
    };
    const { manager, vault, read, modify } = harness([file]);
    await manager.trustExternalFile(vault, "reader.js");
    expect(manager.getIssues().some((i) => /unknown plugin permission: shell/.test(i.message))).toBe(true);
    const iframe = document.querySelector("iframe");
    if (!iframe) throw new Error("missing iframe");

    const allowed = await sendGuestRequest(iframe, "g:1", "vault.read", { path: "a.adoc" });
    expect(read).toHaveBeenCalledWith("a.adoc");
    expect(allowed[0]).toMatchObject({ ok: true, result: "content:a.adoc" });

    const denied = await sendGuestRequest(iframe, "g:2", "vault.write", { path: "a.adoc", content: "x" });
    expect(modify).not.toHaveBeenCalled();
    expect(denied[0]).toMatchObject({ ok: false, error: { name: "CapabilityDeniedError" } });
    expect(manager.getIssues().some((i) => /vault\.write/i.test(i.message))).toBe(true);
  });
});

describe("inbound sandbox flags cannot be forged", () => {
  type RegisterArg = Parameters<PluginManager["register"]>[0];

  it("strips sandbox:true from in-process external plugins and leaves uninstall a no-op", async () => {
    const spoofed = { id: "spoof-ext", name: "Spoof Ext", sandbox: true, onload: () => {} };
    const { manager } = harness([]);
    await manager.register(spoofed as unknown as RegisterArg, "external", { enabled: true });

    expect(Object.hasOwn(spoofed, "sandbox")).toBe(false);
    expect(manager.list()[0].sandboxed).toBe(false);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    await manager.uninstall("spoof-ext");
    expect(manager.list().map((e) => e.plugin.id)).toEqual(["spoof-ext"]);
  });

  it("strips sandbox:true from frozen declarations and community plugins", async () => {
    const frozen = Object.freeze({
      id: "spoof-frozen",
      name: "Spoof Frozen",
      sandbox: true,
      onload: () => {},
    });
    const community = { id: "spoof-community", name: "Spoof Community", sandbox: true, onload: () => {} };
    const { manager } = harness([]);
    await manager.register(frozen as unknown as RegisterArg, "external", { enabled: true });
    await manager.register(community as unknown as RegisterArg, "obsidian", {
      enabled: true,
      installDir: "spoof-community",
    });

    expect(Object.hasOwn(frozen, "sandbox")).toBe(true); // frozen input is not mutated
    expect(manager.list().map((e) => e.sandboxed)).toEqual([false, false]);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });
});

describe("settings surface", () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  function uiApp(manager: PluginManager) {
    return {
      plugins: manager,
      vault: { vaultName: "TestVault", getVaultPath: () => null },
      commands: { revision: new Store(0), list: () => [], execute: vi.fn(async () => {}) },
      workspace: {
        closeModal: vi.fn(),
        state: new Store({ theme: "system", fontSize: 16 }),
        propertiesInDocument: new Store("visible"),
        setTheme: vi.fn(),
        setFontSize: vi.fn(),
        setPropertiesInDocument: vi.fn(),
      },
      obsidianLoadReport: new Store([]),
      obsidianCss: {
        state: new Store({ enabled: false, activeTheme: "", themes: [], snippets: [] }),
      },
    } as never;
  }

  async function render(manager: PluginManager) {
    clearSettingsSection();
    requestSettingsSection("plugins");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(AppContext.Provider, { value: uiApp(manager) }, createElement(SettingsModal)));
    });
  }

  async function unmount() {
    await act(async () => root?.unmount());
    root = null;
    host?.remove();
    host = null;
  }

  afterEach(async () => {
    await unmount();
  });

  it.each([
    ["en", "isolated execution"],
    ["zh", "隔离运行"],
    ["zh-Hant", "隔離運行"],
  ] as const)("renders the isolated execution badge in %s", async (locale, expected) => {
    setLocale(locale);
    const file = {
      name: "iso.js",
      content: sandboxScript({ id: "iso-ui", name: "ISO UI", sandbox: true }),
    };
    const { manager, vault } = harness([file]);
    manager.setBuiltinDefaults(builtinDefaultEnabledMap());
    await manager.trustExternalFile(vault, "iso.js");
    await render(manager);

    const badge = host?.querySelector('[data-testid="plugin-sandbox-badge"]');
    expect(badge?.textContent).toBe(expected);
    expect(host?.querySelector('[data-testid="plugin-item-iso-ui"]')).not.toBeNull();
    expect(host?.querySelector('[data-testid="plugin-uninstall-iso-ui"]')).not.toBeNull();
    expect(host?.querySelectorAll('[data-testid="plugin-sandbox-badge"]')).toHaveLength(1);
  });

  it("never shows the isolated badge or isolated uninstall for a forged in-process plugin", async () => {
    type RegisterArg = Parameters<PluginManager["register"]>[0];
    const external = { id: "spoof-ui", name: "Spoof UI", sandbox: true, onload: () => {} };
    const community = { id: "spoof-obs-ui", name: "Spoof Obs UI", sandbox: true, onload: () => {} };
    const { manager } = harness([]);
    manager.setBuiltinDefaults(builtinDefaultEnabledMap());
    await manager.register(external as unknown as RegisterArg, "external", { enabled: true });
    await manager.register(community as unknown as RegisterArg, "obsidian", {
      enabled: true,
      installDir: "spoof-obs-ui",
    });
    await render(manager);

    expect(host?.querySelectorAll('[data-testid="plugin-sandbox-badge"]')).toHaveLength(0);
    expect(host?.querySelector('[data-testid="plugin-uninstall-spoof-ui"]')).toBeNull();
    expect(host?.querySelector('[data-testid="plugin-item-spoof-ui"]')).not.toBeNull();
    expect(host?.querySelector('[data-testid="plugin-item-spoof-obs-ui"]')).not.toBeNull();
    await manager.uninstall("spoof-ui");
    expect(manager.list().map((e) => e.plugin.id)).toContain("spoof-ui");
  });

  it("uninstalls an isolated plugin from the settings row", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const file = {
      name: "iso.js",
      content: sandboxScript({ id: "iso-ui-2", name: "ISO UI 2", sandbox: true }),
    };
    const { manager, vault } = harness([file]);
    manager.setBuiltinDefaults(builtinDefaultEnabledMap());
    await manager.trustExternalFile(vault, "iso.js");
    await render(manager);
    const uninstall = host?.querySelector('[data-testid="plugin-uninstall-iso-ui-2"]');
    if (!(uninstall instanceof HTMLElement)) throw new Error("missing uninstall button");
    await act(async () => {
      uninstall.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(manager.list()).toEqual([]);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    vi.unstubAllGlobals();
  });
});
