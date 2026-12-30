// @vitest-environment jsdom
/**
 * Phase 3 composed iframe integration: four bridges, default path switching,
 * unified capability/error handling and complete teardown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import {
  assertStructuredCloneable,
  SandboxHost,
  SANDBOX_MESSAGE_TYPE,
  type SandboxCoreServices,
  type SandboxEnvelope,
} from "@core/pluginSandbox";
import { PluginManager, hashPluginContent, type AppHandle } from "@core/plugins";
import { setPluginSafeMode } from "@core/pluginSafeMode";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault, type ObsidianPluginSource, type VaultAdapter } from "@core/vault";
import { confirmAction } from "@core/confirm";
import {
  buildObsidianGuestSource,
} from "@compat/obsidian/sandboxGuest";
import { loadObsidianPlugins, obsidianLoadReport } from "@compat/obsidian/loader";
import {
  obsidianSandboxIssues,
  setSandboxInProcessFallbackIds,
  unloadSandboxedObsidianPlugins,
} from "@compat/obsidian/sandboxLoader";
import {
  composePhase3SandboxBridges,
  handlePhase3UiEnvelope,
  hasCompleteSandboxPhase3CapabilityMapping,
  resolvePhase3Permissions,
  sandboxStructuredUiContributions,
  SANDBOX_PHASE3_METHOD_CAPABILITIES,
  shouldUseSandboxByDefault,
} from "@compat/obsidian/sandboxComposition";
import { SANDBOX_UI_MESSAGE_TYPE } from "@compat/obsidian/sandboxUiBridge";
import { SANDBOX_NETWORK_ERROR_CODES } from "@compat/obsidian/sandboxNetworkBridge";

vi.mock("@core/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
const confirmMock = vi.mocked(confirmAction);

const PLUGIN_ID = "phase3.composed";

interface GuestSim {
  scope: Record<string, unknown>;
  deliver(data: unknown): void;
}

/** Run the srcdoc's inline scripts in an isolated scope (test-side frame simulation). */
function startGuest(srcdoc: string, onPost: (envelope: unknown) => void): GuestSim {
  const scripts = [...srcdoc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (scripts.length < 2) throw new Error("expected bootstrap and guest scripts");
  const listeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const fakeParent = { postMessage: (data: unknown) => onPost(data) };
  const fakeWindow = {
    parent: fakeParent,
    addEventListener: (type: string, cb: (event: { source: unknown; data: unknown }) => void) => {
      if (type === "message") listeners.push(cb);
    },
  };
  const scope: Record<string, unknown> = {
    addEventListener: fakeWindow.addEventListener,
    structuredClone: globalThis.structuredClone?.bind(globalThis),
  };
  for (const script of scripts) {
    const run = new Function("window", "globalThis", script) as (
      win: unknown,
      globals: unknown,
    ) => void;
    run(fakeWindow, scope);
  }
  return {
    scope,
    deliver(data: unknown) {
      for (const cb of listeners) cb({ source: fakeParent, data });
    },
  };
}

function mainJs(body: string): string {
  return `module.exports = class extends require("obsidian").Plugin {\n${body}\n};`;
}

interface AppFixture {
  app: Omit<AppHandle, "ui"> & { plugins: PluginManager };
  manager: PluginManager;
  vault: Vault;
  adapter: MemoryVaultAdapter & VaultAdapter;
  commands: CommandRegistry;
  events: EventBus;
  readSpy: ReturnType<typeof vi.spyOn>;
  createSpy: ReturnType<typeof vi.spyOn>;
  modifySpy: ReturnType<typeof vi.spyOn>;
  renameSpy: ReturnType<typeof vi.spyOn>;
  removeSpy: ReturnType<typeof vi.spyOn>;
}

function makeApp(files: Record<string, string> = { "notes/a.md": "= A" }): AppFixture {
  const adapter = new MemoryVaultAdapter(files) as MemoryVaultAdapter & VaultAdapter;
  adapter.setVaultPath("C:/phase3-vault");
  const events = new EventBus();
  const vault = new Vault(adapter, events);
  const commands = new CommandRegistry();
  const app = {
    vault,
    metadata: { revision: new Store(0) },
    events,
    workspace: { state: new Store<{ root?: string | null }>({ root: null }) },
    documents: {},
    commands,
    requestUrl: vi.fn(async () => ({ status: 200, headers: {}, bodyBase64: "" })),
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  return {
    app: { ...app, plugins: manager },
    manager,
    vault,
    adapter,
    commands,
    events,
    readSpy: vi.spyOn(vault, "read"),
    createSpy: vi.spyOn(vault, "create"),
    modifySpy: vi.spyOn(vault, "modify"),
    renameSpy: vi.spyOn(vault, "rename"),
    removeSpy: vi.spyOn(vault, "remove"),
  };
}

interface ComposedHarness {
  host: SandboxHost;
  guest: GuestSim;
  denied: CapabilityDeniedError[];
  flush(): Promise<void>;
  deliverUi(envelope: unknown): void;
}

function makeComposedHarness(
  fixture: AppFixture,
  source: string,
  permissions: readonly ("vault.read" | "vault.write" | "network" | "clipboard")[],
): ComposedHarness {
  const denied: CapabilityDeniedError[] = [];
  const statusBar = new Map<string, string>();
  const coreServices: Partial<SandboxCoreServices> = {
    registerCommand: (scopedId, meta) => {
      fixture.commands.register({ id: scopedId, name: meta.name, callback: () => {} });
      return () => fixture.commands.removeById(scopedId);
    },
    unregisterCommand: (scopedId) => fixture.commands.removeById(scopedId),
    setStatusBarItem: (id, text) => { statusBar.set(id, text); },
    removeStatusBarItem: (id) => { statusBar.delete(id); },
    listVaultFiles: () => fixture.vault.getFiles().map((f) => f.path),
    subscribeEvent: (event, handler) =>
      fixture.events.on(event as never, (payload) => handler(payload)),
  };
  const composed = composePhase3SandboxBridges({
    app: fixture.app,
    pluginId: PLUGIN_ID,
    declaredPermissions: permissions,
    coreServices,
    channel: "integration-channel",
    onDenied: (err) => {
      if (err instanceof CapabilityDeniedError) denied.push(err);
    },
  });
  const host = new SandboxHost({
    pluginId: PLUGIN_ID,
    declaredPermissions: permissions,
    services: composed.services,
    methodCapabilities: composed.methodCapabilities,
    uiMessageType: composed.uiMessageType,
    uiMessageHandler: (envelope) => handlePhase3UiEnvelope(composed.uiServices, envelope),
    disposeHooks: composed.disposeHooks,
    guestBridgeBootstrap: composed.guestBridgeBootstrap,
    pluginSource: buildObsidianGuestSource({
      pluginId: PLUGIN_ID,
      mainJs: source,
      manifest: { id: PLUGIN_ID, name: "Composed", version: "1.0.0" },
      permissions,
      phase3: true,
    }),
    timeoutMs: 300,
    onDenied: (err) => denied.push(err),
  });
  composed.attachHost(host);
  host.start();
  const child = host.iframe.contentWindow;
  if (!child) throw new Error("iframe has no contentWindow");
  const guest = startGuest(host.iframe.getAttribute("srcdoc") ?? "", (env) => {
    void host.handleMessage(new MessageEvent("message", { origin: "null", source: child, data: env }));
  });
  vi.spyOn(child, "postMessage").mockImplementation(((data: unknown) => {
    guest.deliver(data);
  }) as typeof child.postMessage);
  return {
    host,
    guest,
    denied,
    async flush() {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    deliverUi(envelope: unknown) {
      void host.handleMessage(new MessageEvent("message", { origin: "null", source: child, data: envelope }));
    },
  };
}

function pluginSource(
  id: string,
  mainJs: string,
  extra: Record<string, unknown> = {},
): ObsidianPluginSource {
  return {
    dir: id,
    manifestJson: JSON.stringify({
      id,
      name: `Plugin ${id}`,
      version: "1.0.0",
      author: "tester",
      description: "phase3",
      minAppVersion: "1.0.0",
      ...extra,
    }),
    mainJs,
  };
}

beforeEach(() => {
  localStorage.clear();
  setPluginSafeMode(false);
  setSandboxInProcessFallbackIds([]);
  obsidianSandboxIssues.set([]);
  obsidianLoadReport.set([]);
  sandboxStructuredUiContributions.set([]);
  confirmMock.mockClear();
  document.body.innerHTML = "";
});

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  setSandboxInProcessFallbackIds([]);
  delete (globalThis as Record<string, unknown>).__geodeObsidianPlugins;
});

describe("composed capability map and frozen guest facade", () => {
  it("merges all four bridge maps with own-key protection", () => {
    expect(hasCompleteSandboxPhase3CapabilityMapping()).toBe(true);
    expect(SANDBOX_PHASE3_METHOD_CAPABILITIES["vault.write.create"]).toBe("vault.write");
    expect(SANDBOX_PHASE3_METHOD_CAPABILITIES["vault.write.read"]).toBe("vault.read");
    expect(SANDBOX_PHASE3_METHOD_CAPABILITIES["requestUrl"]).toBe("network");
    expect(SANDBOX_PHASE3_METHOD_CAPABILITIES["clipboard.writeText"]).toBe("clipboard");
    expect(SANDBOX_PHASE3_METHOD_CAPABILITIES["ui.statusBar.setText"]).toBeNull();
    expect(Object.hasOwn(SANDBOX_PHASE3_METHOD_CAPABILITIES, "toString")).toBe(false);
    expect(Object.hasOwn(SANDBOX_PHASE3_METHOD_CAPABILITIES, "__proto__")).toBe(false);
    expect(resolvePhase3Permissions({
      permissions: ["vault.read", "vault.write", "network", "clipboard", "bogus"],
    })).toEqual(["vault.read", "vault.write", "network", "clipboard"]);
  });

  it("exposes hidden frozen bridge APIs without changing the enumerable guest whitelist", async () => {
    const h = makeComposedHarness(makeApp(), mainJs("onload() {}"), ["vault.read"]);
    await h.flush();
    const geode = h.guest.scope["geode"] as Record<string, unknown>;
    expect(Object.isFrozen(geode)).toBe(true);
    expect(Object.keys(geode)).toEqual([
      "call", "registerCommand", "unregisterCommand", "onEvent", "offEvent",
    ]);
    for (const key of ["vault", "network", "clipboard", "ui"]) {
      expect(Object.getOwnPropertyDescriptor(geode, key)?.enumerable).toBe(false);
      expect(Object.isFrozen(geode[key])).toBe(true);
    }
    const srcdoc = h.host.iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).not.toContain("'unsafe-eval'");
    expect(h.host.iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(h.host.iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(() => assertStructuredCloneable({ fn: () => 1 })).toThrow(TypeError);
    h.host.dispose();
  });
});

describe("four-bridge round-trips and denial isolation", () => {
  it("round-trips structured writes, baseline conflict and read legacy semantics", async () => {
    const fixture = makeApp({ "notes/a.md": "= A" });
    const h = makeComposedHarness(fixture, mainJs(`
      async onload() {
        const created = await this.app.vault.create("notes/new.md", "= New");
        const baseline = await this.app.vault.getBaseline("notes/new.md");
        const modified = await this.app.vault.modify("notes/new.md", "= Updated", baseline.baseline);
        const conflict = await this.app.vault.modify("notes/new.md", "= Stale", baseline.baseline);
        const legacy = await this.app.vault.read("notes/a.md");
        globalThis.__RESULT__ = { created, baseline, modified, conflict, legacy };
      }
    `), ["vault.read", "vault.write"]);
    await h.flush();
    const result = h.guest.scope["__RESULT__"] as Record<string, unknown>;
    expect(result["created"]).toMatchObject({ ok: true });
    expect(result["baseline"]).toMatchObject({ ok: true, baseline: { content: "= New" } });
    expect(result["modified"]).toMatchObject({ ok: true });
    expect(result["conflict"]).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(result["legacy"]).toBe("= A");
    expect(fixture.createSpy).toHaveBeenCalledTimes(1);
    expect(h.denied).toEqual([]);
    h.host.dispose();
  });

  it("denies undeclared writes on the host with no backend side effects", async () => {
    const fixture = makeApp();
    const h = makeComposedHarness(fixture, mainJs(`
      async onload() {
        globalThis.__RESULT__ = await this.app.vault.create("notes/forbidden.md", "= No");
      }
    `), ["vault.read"]);
    await h.flush();
    expect(h.guest.scope["__RESULT__"]).toMatchObject({
      ok: false,
      code: "CAPABILITY_DENIED",
    });
    expect(h.denied.some((err) => err.message.includes("vault.write"))).toBe(true);
    expect(fixture.createSpy).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("round-trips declared network/clipboard and rejects undeclared ones without backend calls", async () => {
    const fixture = makeApp();
    const h = makeComposedHarness(fixture, mainJs(`
      async onload() {
        let denied = null;
        try { await this.app.requestUrl("https://example.test/a"); }
        catch (err) { denied = { name: err.name, message: err.message }; }
        globalThis.__DENIED__ = denied;
      }
    `), ["vault.read"]);
    await h.flush();
    expect(h.guest.scope["__DENIED__"]).toMatchObject({
      name: SANDBOX_NETWORK_ERROR_CODES.CAPABILITY_DENIED,
    });
    expect(fixture.app.requestUrl).not.toHaveBeenCalled();
    h.host.dispose();

    const allowed = makeApp();
    const h2 = makeComposedHarness(allowed, mainJs(`
      async onload() {
        globalThis.__HTTP__ = await this.app.requestUrl("https://example.test/ok");
        try { await require("obsidian").requestUrl("file:///etc/passwd"); }
        catch (err) { globalThis.__BAD_URL__ = err.name; }
      }
    `), ["vault.read", "network"]);
    await h2.flush();
    expect(h2.guest.scope["__HTTP__"]).toMatchObject({ status: 200 });
    expect(h2.guest.scope["__BAD_URL__"]).toBe(SANDBOX_NETWORK_ERROR_CODES.INVALID_URL);
    expect(allowed.app.requestUrl).toHaveBeenCalledTimes(1);
    h2.host.dispose();
  });

  it("bridges status bar, notice, structured handles and timer fire/result release", async () => {
    const h = makeComposedHarness(makeApp(), mainJs(`
      async onload() {
        const ui = globalThis.geode.ui;
        const status = await this.addStatusBarItem("ready");
        await ui.showNotice("hello", 1000);
        await ui.showPanel("info", { title: "Info", text: "plain" });
        const timer = await this.registerInterval(() => "tick", 20);
        await ui.releaseHandle(status);
        await ui.releaseHandle("info");
        globalThis.__HANDLES__ = { status, panel: "info", timer };
        try { this.createEl("div"); globalThis.__DOM__ = "unexpected"; }
        catch (err) { globalThis.__DOM__ = { name: err.name, code: err.code }; }
      }
    `), ["vault.read"]);
    await h.flush();
    expect(h.guest.scope["__DOM__"]).toEqual({
      name: "SandboxUiProtocolError",
      code: "UNBRIDGED_DOM_API",
    });
    const handles = h.guest.scope["__HANDLES__"] as Record<string, string>;
    const fireId = "f:unit-1";
    h.deliverUi({
      type: SANDBOX_UI_MESSAGE_TYPE,
      channel: `sandbox:${encodeURIComponent(PLUGIN_ID)}:ui:integration-channel`,
      id: fireId,
      direction: "event",
      method: "ui.timer.fire",
      params: { handleId: handles["timer"], fireId, payload: { n: 1 } },
    });
    await h.flush();
    expect(sandboxStructuredUiContributions.get().map((e) => e.kind)).toEqual(["notice"]);
    h.host.dispose();
    expect(sandboxStructuredUiContributions.get()).toEqual([]);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("normalizes non-cloneable guest payloads across write, network and UI bridges", async () => {
    const fixture = makeApp();
    const h = makeComposedHarness(fixture, mainJs(`
      async onload() {
        globalThis.__WRITE__ = await this.app.vault.modify("notes/a.md", "= X", { fn: () => {} });
        try {
          await this.app.requestUrl({ url: "https://example.test/x", headers: { "X-Fn": () => "no" } });
        } catch (err) {
          globalThis.__NETWORK__ = { name: err.name, message: err.message };
        }
        try {
          await globalThis.geode.ui.registerInterval(() => 1, 20, { fn: () => {} });
        } catch (err) {
          globalThis.__UI__ = { name: err.name, message: err.message };
        }
      }
    `), ["vault.read", "vault.write", "network"]);
    await h.flush();
    expect(h.guest.scope["__WRITE__"]).toMatchObject({
      ok: false,
      code: "INVALID_PAYLOAD",
      message: "payload is not structured-cloneable",
    });
    expect(h.guest.scope["__NETWORK__"]).toMatchObject({
      name: SANDBOX_NETWORK_ERROR_CODES.NON_CLONEABLE,
      message: "request must be structured-cloneable data",
    });
    expect(h.guest.scope["__UI__"]).toEqual({
      name: "SandboxUiProtocolError",
      message: "guest UI request must be structured-cloneable data",
    });
    expect(fixture.modifySpy).not.toHaveBeenCalled();
    expect(fixture.app.requestUrl).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("disposes all bridges synchronously and releases contributions", async () => {
    const fixture = makeApp();
    const h = makeComposedHarness(fixture, mainJs(`
      async onload() {
        await this.addCommand({ id: "composed.ping", name: "Ping", callback() {} });
        await this.registerInterval(() => 1, 1000);
      }
    `), ["vault.read"]);
    await h.flush();
    expect(fixture.commands.list().some((c) => c.id.startsWith("sandbox:"))).toBe(true);
    let pending: unknown;
    const call = h.host.callGuest("ready").catch((err: unknown) => { pending = err; });
    h.host.dispose();
    await call;
    expect(pending).toBeInstanceOf(Error);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(fixture.commands.list().some((c) => c.id.startsWith("sandbox:"))).toBe(false);
  });
});

describe("default sandbox path, fallback and badge derivation", () => {
  it("routes a manifest declaring supported permissions into the iframe by default", async () => {
    const fixture = makeApp();
    const source = pluginSource(PLUGIN_ID, mainJs(`
      onload() { globalThis.__HOST_EVAL__ = true; }
    `), { permissions: ["vault.read"] });
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [source];
    await fixture.adapter.writeConfig("community-plugins.json", JSON.stringify([PLUGIN_ID]));
    const root = fixture.vault.adapter.getVaultPath() ?? "";
    fixture.manager.recordConsent(root, `obsidian:${source.dir}:${PLUGIN_ID}@${hashPluginContent(source.mainJs)}`);
    await loadObsidianPlugins(fixture.app, fixture.vault);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(fixture.manager.list().find((r) => r.plugin.id === PLUGIN_ID)).toMatchObject({
      enabled: true,
      source: "obsidian",
      sandboxed: true,
    });
    expect((globalThis as Record<string, unknown>)["__HOST_EVAL__"]).toBeUndefined();
    unloadSandboxedObsidianPlugins(fixture.manager);
  });

  it("keeps explicit opt-out and fallback ids in-process with no sandbox badge", async () => {
    expect(shouldUseSandboxByDefault({ id: "x", sandbox: false, permissions: ["vault.read"] })).toBe(false);
    expect(shouldUseSandboxByDefault({ id: "x", permissions: ["vault.read"] }, new Set(["x"]))).toBe(false);
    const fixture = makeApp();
    const legacy = pluginSource("legacy-fallback", mainJs(`onload() {}`), {
      permissions: ["vault.read"],
      sandbox: false,
    });
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [legacy];
    await fixture.adapter.writeConfig("community-plugins.json", JSON.stringify(["legacy-fallback"]));
    fixture.manager.recordConsent("", `obsidian:${legacy.dir}:legacy-fallback@${hashPluginContent(legacy.mainJs)}`);
    await loadObsidianPlugins(fixture.app, fixture.vault);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(fixture.manager.list().find((r) => r.plugin.id === "legacy-fallback")).toMatchObject({
      source: "obsidian",
      sandboxed: false,
    });
    unloadSandboxedObsidianPlugins(fixture.manager);
  });

  it("preserves uninstall semantics for a default-sandboxed community plugin", async () => {
    const fixture = makeApp();
    const source = pluginSource(PLUGIN_ID, mainJs(`onload() {}`), { permissions: ["vault.read"] });
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [source];
    await fixture.adapter.writeConfig("community-plugins.json", JSON.stringify([PLUGIN_ID]));
    fixture.manager.recordConsent("C:/phase3-vault", `obsidian:${source.dir}:${PLUGIN_ID}@${hashPluginContent(source.mainJs)}`);
    await loadObsidianPlugins(fixture.app, fixture.vault);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    await fixture.adapter.createFolder(`.obsidian/plugins/${PLUGIN_ID}`);
    await fixture.manager.uninstall(PLUGIN_ID);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(await fixture.adapter.readConfig("community-plugins.json")).toBe("[]");
    expect(fixture.manager.list()).toEqual([]);
    unloadSandboxedObsidianPlugins(fixture.manager);
  });

  it("rejects undeclared capabilities without backend effects on the default path", async () => {
    const fixture = makeApp();
    const source = pluginSource(PLUGIN_ID, mainJs(`onload() {}`), { permissions: ["vault.read"] });
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [source];
    await fixture.adapter.writeConfig("community-plugins.json", JSON.stringify([PLUGIN_ID]));
    fixture.manager.recordConsent("C:/phase3-vault", `obsidian:${source.dir}:${PLUGIN_ID}@${hashPluginContent(source.mainJs)}`);
    const hosts: SandboxHost[] = [];
    const originalStart = SandboxHost.prototype.start;
    const startSpy = vi.spyOn(SandboxHost.prototype, "start").mockImplementation(function (this: SandboxHost) {
      hosts.push(this);
      originalStart.call(this);
    });
    await loadObsidianPlugins(fixture.app, fixture.vault);
    startSpy.mockRestore();
    const host = hosts[0];
    expect(host).toBeDefined();
    const child = host.iframe.contentWindow;
    if (!child) throw new Error("iframe has no contentWindow");
    const outgoing: SandboxEnvelope[] = [];
    vi.spyOn(child, "postMessage").mockImplementation(((data: SandboxEnvelope) => {
      outgoing.push(data);
    }) as typeof child.postMessage);
    await host.handleMessage(new MessageEvent("message", {
      origin: "null",
      source: child,
      data: {
        type: SANDBOX_MESSAGE_TYPE,
        channel: host.channel,
        id: "g:deny",
        direction: "request",
        method: "vault.write.create",
        params: { path: "notes/x.md", content: "x" },
      },
    }));
    expect(outgoing.at(-1)).toMatchObject({
      ok: false,
      error: { name: "CAPABILITY_DENIED" },
    });
    expect(fixture.createSpy).not.toHaveBeenCalled();
    expect(obsidianSandboxIssues.get().some((i) => /vault\.write/.test(i.message))).toBe(true);
    unloadSandboxedObsidianPlugins(fixture.manager);
  });
});
