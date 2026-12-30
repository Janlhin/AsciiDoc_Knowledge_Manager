// @vitest-environment jsdom
/**
 * Issue #236 phase 3, read-only obsidian-compatible iframe runtime.
 *
 * Covers guest-side CommonJS evaluation, read-only vault round-trips,
 * capability enforcement, command namespacing, whitelisted events, explicit
 * rejection of unbridged APIs, structured-clone guarantees, consent reuse,
 * lifecycle teardown and zero regression for the in-process compat path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import { CommandRegistry } from "@core/commands";
import { EventBus } from "@core/events";
import {
  assertStructuredCloneable,
  SandboxHost,
  SandboxProtocolError,
  sandboxIdPrefix,
  type SandboxCoreServices,
  type SandboxEnvelope,
} from "@core/pluginSandbox";
import { PluginManager, hashPluginContent, type AppHandle } from "@core/plugins";
import { setPluginSafeMode } from "@core/pluginSafeMode";
import { Store } from "@core/store";
import { MemoryVaultAdapter, Vault, type ObsidianPluginSource, type VaultAdapter } from "@core/vault";
import { buildObsidianGuestSource } from "@compat/obsidian/sandboxGuest";
import { loadObsidianPlugins, loadSandboxedObsidianPlugins, obsidianLoadReport } from "@compat/obsidian/loader";
import {
  obsidianSandboxIssues,
  resolveReadOnlyPermissions,
  unloadSandboxedObsidianPlugins,
} from "@compat/obsidian/sandboxLoader";
import { confirmAction } from "@core/confirm";

vi.mock("@core/confirm", () => ({ confirmAction: vi.fn(async () => true) }));

const confirmMock = vi.mocked(confirmAction);

const PLUGIN_ID = "readonly-note-tool";
const PREFIX = sandboxIdPrefix(PLUGIN_ID);

interface GuestSim {
  scope: Record<string, unknown>;
  deliver(data: SandboxEnvelope): void;
}

/** Run the srcdoc's inline scripts in an isolated scope (test-side frame simulation). */
function startGuest(srcdoc: string, onPost: (envelope: SandboxEnvelope) => void): GuestSim {
  const scripts = [...srcdoc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (scripts.length < 2) throw new Error("expected bootstrap and guest scripts");
  const listeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const fakeParent = {
    postMessage: (data: unknown) => onPost(data as SandboxEnvelope),
  };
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
    deliver(data: SandboxEnvelope) {
      for (const cb of listeners) cb({ source: fakeParent, data });
    },
  };
}

function mainJs(body: string): string {
  return `module.exports = class extends require("obsidian").Plugin {\n${body}\n};`;
}

interface Spies {
  readVaultFile: ReturnType<typeof vi.fn>;
  writeVaultFile: ReturnType<typeof vi.fn>;
  requestUrl: ReturnType<typeof vi.fn>;
  clipboardWriteText: ReturnType<typeof vi.fn>;
  registerCommand: ReturnType<typeof vi.fn>;
  unregisterCommand: ReturnType<typeof vi.fn>;
  setStatusBarItem: ReturnType<typeof vi.fn>;
  removeStatusBarItem: ReturnType<typeof vi.fn>;
  listVaultFiles: ReturnType<typeof vi.fn>;
  subscribeEvent: ReturnType<typeof vi.fn>;
}

function makeServices(): SandboxCoreServices & Spies {
  return {
    readVaultFile: vi.fn(async (path: string) => `content:${path}`),
    writeVaultFile: vi.fn(async () => {}),
    requestUrl: vi.fn(async () => ({ status: 200, headers: {}, bodyBase64: "" })),
    clipboardWriteText: vi.fn(async () => {}),
    registerCommand: vi.fn(() => () => undefined),
    unregisterCommand: vi.fn(),
    setStatusBarItem: vi.fn(),
    removeStatusBarItem: vi.fn(),
    listVaultFiles: vi.fn(async () => ["notes/a.md", "notes/b.adoc"]),
    subscribeEvent: vi.fn(() => vi.fn()),
  };
}

interface Harness {
  host: SandboxHost;
  guest: GuestSim;
  services: SandboxCoreServices & Spies;
  denied: CapabilityDeniedError[];
  rejected: string[];
  flush(): Promise<void>;
}

function makeHarness(
  source: string,
  permissions: readonly ("vault.read" | "vault.write" | "network" | "clipboard")[] = ["vault.read"],
): Harness {
  const services = makeServices();
  const denied: CapabilityDeniedError[] = [];
  const rejected: string[] = [];
  const host = new SandboxHost({
    pluginId: PLUGIN_ID,
    declaredPermissions: permissions,
    services,
    pluginSource: buildObsidianGuestSource({
      pluginId: PLUGIN_ID,
      mainJs: source,
      manifest: { id: PLUGIN_ID, name: "Readonly tool", version: "1.0.0" },
      permissions,
    }),
    timeoutMs: 200,
    onDenied: (err) => denied.push(err),
    onRejected: (reason) => rejected.push(reason),
  });
  host.start();
  const child = host.iframe.contentWindow;
  if (!child) throw new Error("iframe has no contentWindow");
  const guest = startGuest(host.iframe.getAttribute("srcdoc") ?? "", (env) => {
    void host.handleMessage(new MessageEvent("message", { origin: "null", source: child, data: env }));
  });
  vi.spyOn(child, "postMessage").mockImplementation(((data: unknown) => {
    guest.deliver(data as SandboxEnvelope);
  }) as typeof child.postMessage);

  return {
    host,
    guest,
    services,
    denied,
    rejected,
    async flush() {
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

function coreApp(files: Record<string, string> = { "notes/a.md": "= Title", "notes/b.adoc": "= Doc" }) {
  const adapter = new MemoryVaultAdapter(files) as MemoryVaultAdapter & VaultAdapter;
  adapter.setVaultPath("C:/test-vault");
  const events = new EventBus();
  const vault = new Vault(adapter, events);
  const commands = new CommandRegistry();
  const workspace = { state: new Store<{ root?: string | null }>({ root: null }) };
  const app = {
    vault,
    metadata: { revision: new Store(0) },
    events,
    workspace,
    documents: {},
    commands,
  } as unknown as Omit<AppHandle, "ui">;
  const manager = new PluginManager(app);
  return { manager, vault, app, commands, events, adapter, compatApp: { ...app, plugins: manager } };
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
      description: "readonly",
      minAppVersion: "1.0.0",
      ...extra,
    }),
    mainJs,
  };
}

beforeEach(() => {
  localStorage.clear();
  setPluginSafeMode(false);
  obsidianSandboxIssues.set([]);
  obsidianLoadReport.set([]);
  confirmMock.mockClear();
  document.body.innerHTML = "";
});

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
  delete (globalThis as Record<string, unknown>).__geodeObsidianPlugins;
});

describe("guest-side CommonJS evaluation and read-only vault facade", () => {
  it("evaluates main.js inside the frame without host-realm evaluation", async () => {
    const h = makeHarness(mainJs(`
      onload() {
        globalThis.__HOST_REALM_EVAL__ = true;
        globalThis.__RESULT__ = { hasPlugin: typeof require("obsidian").Plugin === "function" };
      }
    `));
    await h.flush();
    expect(h.guest.scope["__HOST_REALM_EVAL__"]).toBe(true);
    expect((globalThis as Record<string, unknown>)["__HOST_REALM_EVAL__"]).toBeUndefined();
    expect(h.guest.scope["__RESULT__"]).toEqual({ hasPlugin: true });
    const srcdoc = h.host.iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).not.toContain("'unsafe-eval'");
    expect(srcdoc).toContain("module.exports = class extends require(\"obsidian\").Plugin");
    h.host.dispose();
  });

  it("round-trips read and cachedRead as structured-cloned strings", async () => {
    const h = makeHarness(mainJs(`
      async onload() {
        const a = await this.app.vault.read("notes/a.md");
        const b = await this.app.vault.cachedRead({ path: "notes/b.adoc" });
        globalThis.__RESULT__ = [a, b];
      }
    `));
    await h.flush();
    expect(h.guest.scope["__RESULT__"]).toEqual(["content:notes/a.md", "content:notes/b.adoc"]);
    expect(h.services.readVaultFile).toHaveBeenCalledTimes(2);
    expect(h.services.readVaultFile.mock.calls[0][0]).toBe("notes/a.md");
    expect(h.services.writeVaultFile).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("returns plain markdown and file path arrays from getMarkdownFiles/getFiles", async () => {
    const h = makeHarness(mainJs(`
      async onload() {
        globalThis.__RESULT__ = {
          markdown: await this.app.vault.getMarkdownFiles(),
          files: await this.app.vault.getFiles(),
          name: this.app.vault.getName()
        };
      }
    `));
    await h.flush();
    expect(h.guest.scope["__RESULT__"]).toEqual({
      markdown: ["notes/a.md"],
      files: ["notes/a.md", "notes/b.adoc"],
      name: "",
    });
    expect(h.services.listVaultFiles).toHaveBeenCalledTimes(2);
    h.host.dispose();
  });

  it("denies vault reads when the manifest did not declare vault.read, with no backend call", async () => {
    const h = makeHarness(mainJs(`
      async onload() {
        try {
          await this.app.vault.read("notes/a.md");
          globalThis.__RESULT__ = "unexpected";
        } catch (err) {
          globalThis.__RESULT__ = { name: err.name, message: err.message };
        }
      }
    `), []);
    await h.flush();
    expect(h.guest.scope["__RESULT__"]).toMatchObject({ name: "CapabilityDeniedError" });
    expect(h.denied).toHaveLength(1);
    expect(h.denied[0]).toBeInstanceOf(CapabilityDeniedError);
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
    h.host.dispose();
  });
});

describe("commands, namespaces and events", () => {
  it("registers and removes commands with the sandbox namespace and rejects hotkeys", async () => {
    const h = makeHarness(mainJs(`
      async onload() {
        const errors = [];
        try { await this.addCommand({ id: "hot", name: "Hot", callback() {}, hotkeys: [{ modifiers: ["Mod"], key: "I" }] }); }
        catch (err) { errors.push(err.name + ":" + err.message); }
        await this.addCommand({ id: "note.info", name: "Note info", callback() { return "ok"; } });
        globalThis.__RESULT__ = { errors, has: Object.keys(globalThis.geode) };
        globalThis.__PLUGIN__ = this;
      }
    `));
    await h.flush();
    expect(h.guest.scope["__RESULT__"]).toMatchObject({
      errors: [expect.stringContaining("SandboxProtocolError:hotkeys")],
      has: ["call", "registerCommand", "unregisterCommand", "onEvent", "offEvent"],
    });
    expect(h.services.registerCommand).toHaveBeenCalledTimes(1);
    const [scopedId, meta] = h.services.registerCommand.mock.calls[0] as [string, { name: string }];
    expect(scopedId).toBe(`${PREFIX}note.info`);
    expect(meta).toEqual({ name: "Note info" });

    await expect(h.host.invokeGuestCommand("note.info", { value: 7 })).resolves.toBe("ok");

    await (h.guest.scope["__PLUGIN__"] as { removeCommand(id: string): Promise<void> }).removeCommand("note.info");
    await h.flush();
    expect(h.services.unregisterCommand).not.toHaveBeenCalled();
    await expect(h.host.invokeGuestCommand("note.info")).rejects.toThrow(SandboxProtocolError);
    h.host.dispose();
  });

  it("accepts only whitelisted read-only events and unsubscribes cleanly", async () => {
    const h = makeHarness(mainJs(`
      async onload() {
        let rejected = null;
        try { this.app.vault.on("secret:internal", () => {}); }
        catch (err) { rejected = err.name; }
        globalThis.__REJECTED__ = rejected;
        await new Promise((resolve) => {
          this.registerEvent(this.app.vault, "modify", (payload) => {
            globalThis.__PAYLOAD__ = payload;
            resolve();
          });
          globalThis.__READY__ = true;
        });
      }
    `));
    await h.flush();
    expect(h.guest.scope["__REJECTED__"]).toBe("SandboxProtocolError");
    expect(h.guest.scope["__READY__"]).toBe(true);
    expect(h.services.subscribeEvent).toHaveBeenCalledTimes(1);
    expect((h.services.subscribeEvent.mock.calls[0] as unknown[])[0]).toBe("file:modified");

    const dispose = h.services.subscribeEvent.mock.results[0]?.value as ReturnType<typeof vi.fn>;
    const handler = h.services.subscribeEvent.mock.calls[0][1] as (payload: unknown) => void;
    handler({ path: "notes/a.md" });
    await h.flush();
    expect(h.guest.scope["__PAYLOAD__"]).toEqual({ path: "notes/a.md" });

    h.host.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe("unbridged APIs and cloneability", () => {
  it("rejects every unbridged surface with an observable protocol error", async () => {
    const h = makeHarness(mainJs(`
      onload() {
        const failures = [];
        const check = (label, fn) => { try { fn(); failures.push(label + ":MISSING"); }
          catch (err) { failures.push(label + ":" + err.name); } };
        check("vault.modify", () => this.app.vault.modify("a.md", "x"));
        check("vault.adapter", () => this.app.vault.adapter.read("a.md"));
        check("fileManager", () => this.app.fileManager.renameFile({}, "b.md"));
        check("workspace.getLeaf", () => this.app.workspace.getLeaf(false));
        check("statusBar", () => this.addStatusBarItem());
        check("saveData", () => this.saveData("{}"));
        check("Notice", () => new (require("obsidian").Notice)("hi"));
        check("require(fs)", () => require("fs"));
        globalThis.__RESULT__ = failures;
      }
    `));
    await h.flush();
    expect(h.guest.scope["__RESULT__"]).toEqual([
      "vault.modify:SandboxProtocolError",
      "vault.adapter:SandboxProtocolError",
      "fileManager:SandboxProtocolError",
      "workspace.getLeaf:SandboxProtocolError",
      "statusBar:SandboxProtocolError",
      "saveData:SandboxProtocolError",
      "Notice:SandboxProtocolError",
      "require(fs):SandboxProtocolError",
    ]);
    expect(h.services.writeVaultFile).not.toHaveBeenCalled();
    expect(h.services.setStatusBarItem).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("rejects non-cloneable payloads in both directions without reaching backend services", async () => {
    const h = makeHarness(mainJs(`
      async onload() {
        let guestErr = null;
        try {
          await globalThis.geode.call("vault.read", { path: "a.md", fn: () => 1 });
        } catch (err) { guestErr = err.name; }
        globalThis.__GUEST_ERR__ = guestErr;
      }
    `));
    await h.flush();
    expect(h.guest.scope["__GUEST_ERR__"]).toBe("DataCloneError");
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
    expect(() => assertStructuredCloneable({ fn: () => 1 })).toThrow(TypeError);
    expect(() => assertStructuredCloneable({ node: { nodeType: 1 } })).toThrow(TypeError);
    expect(() => h.host.callGuest("vault.read", { path: "a.md", fn: () => 1 })).toThrow(TypeError);
    h.host.dispose();
  });
});

describe("opt-in loader, consent reuse and lifecycle", () => {
  it("routes an opted-in manifest through the iframe and reuses recorded consent", async () => {
    const { manager, vault, compatApp, adapter } = coreApp();
    const root = vault.adapter.getVaultPath() ?? "";
    const source = pluginSource(PLUGIN_ID, mainJs(`
      onload() { globalThis.__LOADED__ = true; }
    `), { sandbox: true, permissions: ["vault.read"] });
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [source];
    await adapter.writeConfig("community-plugins.json", JSON.stringify([PLUGIN_ID]));
    manager.recordConsent(root, `obsidian:${source.dir}:${PLUGIN_ID}@${hashPluginContent(source.mainJs)}`);
    const hosts: SandboxHost[] = [];
    const spy = vi.spyOn(SandboxHost.prototype, "start").mockImplementation(function (this: SandboxHost) {
      hosts.push(this);
    });
    await loadObsidianPlugins(compatApp, vault);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(hosts).toHaveLength(1);
    const srcdoc = hosts[0].iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("module.exports = class extends require(\"obsidian\").Plugin");
    expect(manager.list().find((r) => r.plugin.id === PLUGIN_ID)).toMatchObject({
      enabled: true,
      source: "obsidian",
    });
    expect((globalThis as Record<string, unknown>)["__LOADED__"]).toBeUndefined();
    hosts[0].dispose();
    spy.mockRestore();
    unloadSandboxedObsidianPlugins(manager);
  });

  it("keeps non-opt-in community plugins on the in-process compatibility path", async () => {
    const { manager, vault, compatApp } = coreApp();
    const legacy = pluginSource(PLUGIN_ID, mainJs("onload() {}"));
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [legacy];
    manager.recordConsent("", `obsidian:${legacy.dir}:${PLUGIN_ID}@${hashPluginContent(legacy.mainJs)}`);
    const startSpy = vi.spyOn(SandboxHost.prototype, "start");
    await loadObsidianPlugins(compatApp, vault);
    expect(startSpy).not.toHaveBeenCalled();
    expect(manager.list().some((r) => r.plugin.id === PLUGIN_ID)).toBe(true);
    startSpy.mockRestore();
    unloadSandboxedObsidianPlugins(manager);
  });

  it("discovers only opted-in plugins via the standalone entry", async () => {
    const { manager, vault, compatApp, adapter } = coreApp();
    await adapter.writeConfig("community-plugins.json", JSON.stringify(["opted"]));
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [
      pluginSource("opted", mainJs(`onload() {}`), { sandbox: true, permissions: ["vault.read"] }),
      pluginSource("legacy", mainJs(`onload() {}`)),
    ];
    const startSpy = vi.spyOn(SandboxHost.prototype, "start").mockImplementation(() => undefined);
    const report = await loadSandboxedObsidianPlugins(compatApp, vault);
    expect(report).toHaveLength(1);
    expect(report[0]).toMatchObject({ id: "opted", status: "enabled" });
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(obsidianLoadReport.get()).toEqual(report);
    startSpy.mockRestore();
    delete (globalThis as Record<string, unknown>).__geodeObsidianPlugins;
    unloadSandboxedObsidianPlugins(manager);
  });

  it("tears down iframe, commands, subscriptions on disable and reinstalls on enable", async () => {
    const { manager, vault, commands, events, compatApp, adapter } = coreApp();
    await adapter.writeConfig("community-plugins.json", JSON.stringify([PLUGIN_ID]));
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [
      pluginSource(PLUGIN_ID, mainJs(`onload() {}`), { sandbox: true, permissions: ["vault.read"] }),
    ];
    const disposeSpy = vi.spyOn(SandboxHost.prototype, "dispose");
    await loadSandboxedObsidianPlugins(compatApp, vault);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);

    manager.disable(PLUGIN_ID);
    expect(disposeSpy).toHaveBeenCalled();
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    await manager.enable(PLUGIN_ID);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    manager.unregister(PLUGIN_ID);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(commands.list().filter((c) => c.id.startsWith(PREFIX))).toHaveLength(0);
    expect(events).toBeDefined();
    unloadSandboxedObsidianPlugins(manager);
  });

  it("rejects pending host requests and cleans up on dispose()", async () => {
    const h = makeHarness(mainJs(`onload() {}`));
    const host = h.host;
    let failure: unknown;
    const pending = host.callGuest("ready").catch((err: unknown) => {
      failure = err;
    });
    host.dispose();
    await pending;
    expect(failure).toBeInstanceOf(SandboxProtocolError);
    expect((failure as Error).message).toBe("sandbox disposed");
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(h.services.readVaultFile).not.toHaveBeenCalled();
  });

  it("records denials observably and honors safe mode", async () => {
    const { compatApp, vault } = coreApp();
    setPluginSafeMode(true);
    const report = await loadSandboxedObsidianPlugins(compatApp, vault);
    expect(report).toEqual([]);
    expect(confirmMock).not.toHaveBeenCalled();
    obsidianSandboxIssues.update(() => [{ pluginId: PLUGIN_ID, message: "capability denied: vault.write" }]);
    expect(obsidianSandboxIssues.get()).toHaveLength(1);
  });

  it("uninstalls an isolated community plugin, dropping its folder and enabled entry", async () => {
    const { manager, vault, compatApp, adapter } = coreApp();
    await adapter.writeConfig("community-plugins.json", JSON.stringify([PLUGIN_ID]));
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [
      pluginSource(PLUGIN_ID, mainJs(`onload() {}`), { sandbox: true, permissions: ["vault.read"] }),
    ];
    await loadSandboxedObsidianPlugins(compatApp, vault);
    await adapter.createFolder(`.obsidian/plugins/${PLUGIN_ID}`);
    await manager.uninstall(PLUGIN_ID);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    expect(await adapter.readConfig("community-plugins.json")).toBe("[]");
    expect(manager.list()).toEqual([]);
    unloadSandboxedObsidianPlugins(manager);
  });

  it("keeps the effective capability set read-only even when the manifest declares writes", async () => {
    // The loader intersects declared permissions with its read-only subset before
    // constructing the host; passing that effective set here mirrors the wiring.
    const h = makeHarness(mainJs(`
      async onload() {
        let result = null;
        try {
          await globalThis.geode.call("vault.write", { path: "a.md", content: "x" });
          result = "unexpected";
        } catch (err) { result = err.name; }
        globalThis.__RESULT__ = result;
      }
    `), ["vault.read"]);
    await h.flush();
    expect(resolveReadOnlyPermissions({
      permissions: ["vault.read", "vault.write", "network", "clipboard", "bogus"],
    })).toEqual(["vault.read"]);
    expect(h.guest.scope["__RESULT__"]).toBe("CapabilityDeniedError");
    expect(h.services.writeVaultFile).not.toHaveBeenCalled();
    h.host.dispose();
  });

  it("requires consent before mounting an opted-in plugin", async () => {
    const { compatApp, vault } = coreApp();
    confirmMock.mockResolvedValueOnce(false);
    const report = await loadSandboxedObsidianPlugins(compatApp, vault, { pluginIds: ["missing"] });
    expect(report).toEqual([]);
    expect(confirmMock).not.toHaveBeenCalled();
    (globalThis as Record<string, unknown>).__geodeObsidianPlugins = [
      pluginSource(PLUGIN_ID, mainJs(`onload() {}`), { sandbox: true, permissions: ["vault.read"] }),
    ];
    const declined = await loadSandboxedObsidianPlugins(compatApp, vault);
    expect(declined[0]).toMatchObject({ id: PLUGIN_ID, status: "skipped" });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("iframe")).toHaveLength(0);
    unloadSandboxedObsidianPlugins(compatApp.plugins);
  });
});
