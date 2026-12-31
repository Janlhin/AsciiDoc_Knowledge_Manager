// @vitest-environment jsdom
/**
 * Single-file write bridge for sandboxed external plugins.
 *
 * Checks the guest/host write facade roundtrip, capability denial without
 * backend side effects, early path/payload rejection, structured baseline and
 * conflict results, method mapping completeness, and disposal of pending work.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "@core/events";
import { MemoryVaultAdapter, Vault } from "@core/vault";
import { CapabilityDeniedError } from "@core/pluginCapabilities";
import type { PluginPermission } from "@core/pluginPermissions";
import {
  assertStructuredCloneable,
  buildSandboxDocument,
  SANDBOX_MESSAGE_TYPE,
  SandboxHost,
  type SandboxCoreServices,
  type SandboxEnvelope,
} from "@core/pluginSandbox";
import {
  createSandboxWriteDispatcher,
  createSandboxWriteServices,
  installSandboxWriteApi,
  SANDBOX_WRITE_API_METHOD_MAP,
  SANDBOX_WRITE_METHOD_CAPABILITIES,
  SANDBOX_WRITE_SERVICE_MAP,
  type SandboxBaseline,
  type SandboxVaultWriteApi,
  type SandboxWriteTransport,
} from "@compat/obsidian/sandboxWriteBridge";
import { buildPhase3GuestBridgeBootstrap } from "@compat/obsidian/sandboxGuestBridgeBootstrap";

const ADOC = ":spec: target.adoc\n\nxref:{spec}[]\ninclude::parts/a.adoc[]\n";

interface Harness {
  vault: Vault;
  services: ReturnType<typeof createSandboxWriteServices>;
  dispatcher: ReturnType<typeof createSandboxWriteDispatcher>;
  denied: Error[];
  calls: Array<{ method: string; params: unknown }>;
  transport: SandboxWriteTransport;
  api: SandboxVaultWriteApi;
}

async function makeHarness(
  seed: Record<string, string> = {},
  permissions: readonly PluginPermission[] = ["vault.read", "vault.write"],
): Promise<Harness> {
  const vault = new Vault(new MemoryVaultAdapter(seed), new EventBus());
  await vault.load();
  const services = createSandboxWriteServices({ vault });
  const denied: Error[] = [];
  const dispatcher = createSandboxWriteDispatcher({
    pluginId: "third-party.editor",
    declaredPermissions: permissions,
    services,
    onDenied: (err) => denied.push(err),
  });
  const calls: Array<{ method: string; params: unknown }> = [];
  const transport: SandboxWriteTransport = {
    call: async (method, params) => {
      calls.push({ method, params });
      const result = await dispatcher.handle(method, params);
      assertStructuredCloneable(result);
      return structuredClone(result);
    },
  };
  const api = installSandboxWriteApi(transport);
  return { vault, services, dispatcher, denied, calls, transport, api };
}

function assertPlainResult(value: unknown): void {
  assertStructuredCloneable(value);
  expect(value).not.toBeNull();
  expect(typeof value).toBe("object");
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  expect(Object.hasOwn(value as object, "stack")).toBe(false);
}

function makeHost(permissions: readonly PluginPermission[] = []) {
  const services: SandboxCoreServices & {
    readVaultFile: ReturnType<typeof vi.fn>;
    writeVaultFile: ReturnType<typeof vi.fn>;
  } = {
    readVaultFile: vi.fn(async () => "content"),
    writeVaultFile: vi.fn(async () => undefined),
    requestUrl: vi.fn(async () => ({ status: 200, headers: {}, bodyBase64: "" })),
    clipboardWriteText: vi.fn(async () => undefined),
  };
  const denied: CapabilityDeniedError[] = [];
  const host = new SandboxHost({
    pluginId: "third-party.editor",
    declaredPermissions: permissions,
    services,
    channel: "write-bridge-channel",
    timeoutMs: 100,
    onDenied: (err) => denied.push(err),
  });
  host.start();
  const outgoing: SandboxEnvelope[] = [];
  const child = host.iframe.contentWindow;
  if (!child) throw new Error("jsdom iframe has no contentWindow");
  vi.spyOn(child, "postMessage").mockImplementation(((data: unknown) => {
    outgoing.push(data as SandboxEnvelope);
  }) as typeof child.postMessage);
  return { host, services, denied, outgoing, child };
}

function guestRequest(
  host: SandboxHost,
  child: Window,
  id: string,
  method: string,
  params?: unknown,
): Promise<void> {
  return host.handleMessage(new MessageEvent("message", {
    origin: "null",
    source: child,
    data: {
      type: SANDBOX_MESSAGE_TYPE,
      channel: host.channel,
      id,
      direction: "request",
      method,
      params,
    } satisfies SandboxEnvelope,
  }));
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("guest write facade roundtrip", () => {
  it("creates, reads, modifies, renames and deletes a note with vault.write declared", async () => {
    const { vault, api } = await makeHarness();

    expect(await api.create("notes/a.md", "# A\n")).toEqual({ ok: true });
    expect(await api.read("notes/a.md")).toEqual({ ok: true, content: "# A\n" });

    const base = await api.getBaseline("notes/a.md");
    expect(base.ok).toBe(true);
    if (!base.ok) throw new Error("expected baseline");
    expect(base.baseline.content).toBe("# A\n");

    expect(await api.modify("notes/a.md", "# A2\n", base.baseline)).toEqual({ ok: true });
    expect(await api.read("notes/a.md")).toEqual({ ok: true, content: "# A2\n" });

    expect(await api.rename("notes/a.md", "notes/b.md")).toEqual({ ok: true });
    expect(await api.read("notes/a.md")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await api.read("notes/b.md")).toEqual({ ok: true, content: "# A2\n" });

    expect(await api.delete("notes/b.md")).toEqual({ ok: true });
    expect(vault.fileExists("notes/b.md")).toBe(false);
    expect(await api.read("notes/b.md")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    await expect(vault.read("notes/a.md")).rejects.toThrow();
  });

  it("creates folders through the same structured contract", async () => {
    const { vault, api } = await makeHarness();
    expect(await api.createFolder("letters")).toEqual({ ok: true });
    expect(vault.folderExists("letters")).toBe(true);
    expect(await api.create("letters/one.md", "ok")).toEqual({ ok: true });
    expect(await api.read("letters/one.md")).toEqual({ ok: true, content: "ok" });
  });
});

describe("capability enforcement", () => {
  it("denies every write method without backend side effects when vault.write is undeclared", async () => {
    const { vault, api, denied } = await makeHarness({}, []);
    const create = vi.spyOn(vault, "create");
    const modify = vi.spyOn(vault, "modify");
    const writeFileChecked = vi.spyOn(vault, "writeFileChecked");
    const rename = vi.spyOn(vault, "rename");
    const remove = vi.spyOn(vault, "remove");

    expect(await api.create("new.md", "text")).toMatchObject({
      ok: false,
      code: "CAPABILITY_DENIED",
    });
    expect(await api.modify("new.md", "text")).toMatchObject({
      ok: false,
      code: "CAPABILITY_DENIED",
    });
    expect(await api.rename("new.md", "other.md")).toMatchObject({
      ok: false,
      code: "CAPABILITY_DENIED",
    });
    expect(await api.delete("new.md")).toMatchObject({ ok: false, code: "CAPABILITY_DENIED" });

    expect(denied).toHaveLength(4);
    expect(create).not.toHaveBeenCalled();
    expect(modify).not.toHaveBeenCalled();
    expect(writeFileChecked).not.toHaveBeenCalled();
    expect(rename).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(vault.fileExists("new.md")).toBe(false);
  });

  it("keeps baseline reads on vault.read rather than vault.write", async () => {
    const { api } = await makeHarness({ "a.md": "seed" }, ["vault.write"]);
    expect(await api.getBaseline("a.md")).toMatchObject({
      ok: false,
      code: "CAPABILITY_DENIED",
    });
    expect(await api.create("b.md", "ok")).toEqual({ ok: true });
    expect(await api.read("b.md")).toMatchObject({ ok: false, code: "CAPABILITY_DENIED" });
  });

  it("uses the real SandboxHost capability gate for vault.write", async () => {
    const deniedHost = makeHost([]);
    await guestRequest(deniedHost.host, deniedHost.child, "g:1", "vault.write", {
      path: "a.md",
      content: "body",
    });
    expect(deniedHost.denied).toHaveLength(1);
    expect(deniedHost.denied[0]).toBeInstanceOf(CapabilityDeniedError);
    expect(deniedHost.services.writeVaultFile).not.toHaveBeenCalled();
    expect(deniedHost.outgoing.at(-1)).toMatchObject({ ok: false });
    deniedHost.host.dispose();

    const allowedHost = makeHost(["vault.write"]);
    await guestRequest(allowedHost.host, allowedHost.child, "g:1", "vault.write", {
      path: "a.md",
      content: "body",
    });
    expect(allowedHost.denied).toHaveLength(0);
    expect(allowedHost.services.writeVaultFile).toHaveBeenCalledWith("a.md", "body");
    expect(allowedHost.outgoing.at(-1)).toMatchObject({ ok: true });
    allowedHost.host.dispose();
  });
});

describe("early guest-side rejection", () => {
  it("rejects traversal, absolute and control-character paths before any RPC", async () => {
    const { api, calls } = await makeHarness({ "a.md": "seed" });
    const badPaths = ["../escape.md", "/abs.md", "\\abs.md", "C:\\evil.md", "a/../../b.md", "a\0b.md"];
    for (const path of badPaths) {
      expect(await api.create(path, "x")).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await api.modify(path, "x")).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await api.delete(path)).toMatchObject({ ok: false, code: "INVALID_PATH" });
    }
    expect(await api.rename("a.md", "sub/../escape.md")).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(calls).toHaveLength(0);

    expect(await api.create("../escape.md", "x")).toMatchObject({
      ok: false,
      code: "INVALID_PATH",
    });
  });

  it("rejects non-cloneable payloads locally and on the host dispatcher", async () => {
    const { api, dispatcher, calls } = await makeHarness({ "a.md": "seed" });
    const fn = () => "bad";
    const node = document.createElement("div");
    const badBaseline = { content: "seed", extra: fn } as unknown as SandboxBaseline;

    expect(await api.modify("a.md", fn as unknown as string)).toMatchObject({
      ok: false,
      code: "INVALID_PAYLOAD",
    });
    expect(await api.create("b.md", node as unknown as string)).toMatchObject({
      ok: false,
      code: "INVALID_PAYLOAD",
    });
    expect(await api.modify("a.md", "next", badBaseline)).toMatchObject({
      ok: false,
      code: "INVALID_PAYLOAD",
    });
    expect(calls).toHaveLength(0);

    expect(await dispatcher.handle("vault.write.create", {
      path: "b.md",
      content: fn,
    })).toMatchObject({ ok: false, code: "INVALID_PAYLOAD" });
    expect(await dispatcher.handle("vault.write.create", {
      path: "../b.md",
      content: "x",
    })).toMatchObject({ ok: false, code: "INVALID_PATH" });
    expect(await dispatcher.handle("vault.write.unknown", {})).toMatchObject({
      ok: false,
      code: "UNKNOWN_METHOD",
    });
  });
});

describe("structured write conflict and baseline results", () => {
  it("returns structured CONFLICT for duplicate create and stale baseline", async () => {
    const { vault, api } = await makeHarness({ "existing.md": "original" });

    const duplicate = await api.create("existing.md", "overwrite");
    expect(duplicate).toEqual({
      ok: false,
      code: "CONFLICT",
      message: expect.any(String),
    });
    assertPlainResult(duplicate);
    expect(await vault.read("existing.md")).toBe("original");

    const base = await api.getBaseline("existing.md");
    if (!base.ok) throw new Error("expected baseline");
    await vault.modify("existing.md", "edited externally");

    const conflict = await api.modify("existing.md", "edited from guest", base.baseline);
    expect(conflict).toMatchObject({ ok: false, code: "CONFLICT" });
    assertPlainResult(conflict);
    expect(await vault.read("existing.md")).toBe("edited externally");

    const fresh = await api.getBaseline("existing.md");
    if (!fresh.ok) throw new Error("expected baseline");
    expect(await api.modify("existing.md", "edited from guest", fresh.baseline)).toEqual({ ok: true });
    expect(await vault.read("existing.md")).toBe("edited from guest");
  });

  it("maps a backend checked-write conflict to a plain result without stacks", async () => {
    const { vault, api } = await makeHarness({ "a.md": "initial" });
    const base = await api.getBaseline("a.md");
    if (!base.ok) throw new Error("expected baseline");
    vi.spyOn(vault, "writeFileChecked").mockResolvedValue({ status: "conflict" });

    const result = await api.modify("a.md", "changed", base.baseline);
    expect(result).toMatchObject({ ok: false, code: "CONFLICT" });
    assertPlainResult(result);
    expect(await vault.read("a.md")).toBe("initial");
  });

  it("reuses the format contract and returns structured denials without writes", async () => {
    const { vault, api } = await makeHarness({ "doc.adoc": ADOC });

    const badMd = await api.create("bad.md", "xref:target.adoc[]");
    expect(badMd).toMatchObject({ ok: false, code: "FORMAT_CONTRACT" });
    assertPlainResult(badMd);
    expect(vault.fileExists("bad.md")).toBe(false);

    expect(await api.delete("doc.adoc")).toMatchObject({
      ok: false,
      code: "FORMAT_CONTRACT",
    });
    expect(await api.rename("doc.adoc", "doc.md")).toMatchObject({
      ok: false,
      code: "FORMAT_CONTRACT",
    });
    expect(await vault.read("doc.adoc")).toBe(ADOC);
  });

  it("converts unexpected host exceptions into plain data", async () => {
    const { api, services } = await makeHarness({ "a.md": "seed" });
    vi.spyOn(services, "readFile").mockRejectedValue(new Error("backend exploded"));

    const result = await api.read("a.md");
    expect(result).toEqual({ ok: false, code: "IO_ERROR", message: "backend exploded" });
    assertPlainResult(result);
  });
});

describe("method mapping and object isolation", () => {
  it("maps every guest method to one capability and one narrow host service", async () => {
    const { api, services, calls } = await makeHarness({ "a.md": "seed" });
    expect(Object.keys(SANDBOX_WRITE_API_METHOD_MAP)).toEqual([
      "read",
      "getBaseline",
      "create",
      "modify",
      "rename",
      "delete",
      "createFolder",
    ]);
    for (const [guestMethod, rpcMethod] of Object.entries(SANDBOX_WRITE_API_METHOD_MAP)) {
      const capability = SANDBOX_WRITE_METHOD_CAPABILITIES[rpcMethod as keyof typeof SANDBOX_WRITE_METHOD_CAPABILITIES];
      expect(["vault.read", "vault.write"]).toContain(capability);
      const serviceKey = SANDBOX_WRITE_SERVICE_MAP[rpcMethod as keyof typeof SANDBOX_WRITE_SERVICE_MAP];
      expect(typeof services[serviceKey]).toBe("function");
      expect(typeof api[guestMethod as keyof SandboxVaultWriteApi]).toBe("function");
    }
    expect(Object.keys(SANDBOX_WRITE_METHOD_CAPABILITIES).sort()).toEqual(
      Object.keys(SANDBOX_WRITE_SERVICE_MAP).sort(),
    );

    await api.read("a.md");
    await api.getBaseline("a.md");
    await api.create("b.md", "B");
    await api.modify("b.md", "B2");
    await api.rename("b.md", "c.md");
    await api.delete("c.md");
    await api.createFolder("dir");
    expect(calls.map((call) => call.method)).toEqual(
      Object.values(SANDBOX_WRITE_API_METHOD_MAP),
    );
  });

  it("exposes only frozen plain data and no live host objects", async () => {
    const { api, services, transport } = await makeHarness({ "a.md": "seed" });
    expect(Object.isFrozen(api)).toBe(true);
    expect(transport.vault).toBe(api);
    expect(Object.isFrozen(transport.vault as object)).toBe(true);
    expect(Object.keys(services).sort()).toEqual([
      "createFile",
      "createFolder",
      "deleteFile",
      "getBaseline",
      "modifyFile",
      "readFile",
      "renameFile",
    ]);

    for (const result of [
      await api.read("a.md"),
      await api.getBaseline("a.md"),
      await api.create("b.md", "B"),
      await api.rename("b.md", "c.md"),
      await api.delete("c.md"),
    ]) {
      assertPlainResult(result);
    }

    const frozenTransport = Object.freeze({
      call: vi.fn(async (method: string, params?: unknown) =>
        ({ ok: true, params: { method, params } })),
    });
    const standalone = installSandboxWriteApi(frozenTransport);
    expect(Object.isFrozen(standalone)).toBe(true);
    expect("vault" in frozenTransport).toBe(false);
    expect(await standalone.create("x.md", "X")).toEqual({
      ok: true,
      params: { method: "vault.write.create", params: { path: "x.md", content: "X" } },
    });
  });
});

describe("disposal", () => {
  it("rejects in-flight facade requests and blocks new ones after dispose", async () => {
    const call = vi.fn(() => new Promise<unknown>(() => undefined));
    const api = installSandboxWriteApi({ call });
    const pending = api.create("a.md", "never");
    await Promise.resolve();
    expect(call).toHaveBeenCalledTimes(1);

    api.dispose();
    await expect(pending).rejects.toThrow(/disposed/);
    await expect(api.read("a.md")).rejects.toThrow(/disposed/);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("does not affect another bridge instance on dispose", async () => {
    const { api } = await makeHarness();
    const other = await makeHarness();
    other.api.dispose();
    expect(await api.create("alive.md", "yes")).toEqual({ ok: true });
  });
});

describe("sandbox bootstrap compatibility", () => {
  it("builds an iframe document whose geode transport supports the write RPC shape", () => {
    const html = buildSandboxDocument({ channel: "c", timeoutMs: 100 });
    expect(html).toContain("window.parent.postMessage");
    expect(html).toContain("checkCloneable");
    expect(html).toContain('"geode"');
  });
});

/** Issue #406: reserved dot-directories must never be reachable from the write bridge. */
const RESERVED_PATHS = [
  ".obsidian",
  ".obsidian/community-plugins.json",
  ".obsidian/plugins/evil/main.js",
  ".obsidian/appearance.json",
  ".OBSIDIAN/appearance.json",
  "./.obsidian/community-plugins.json",
  "././.obsidian/plugins/evil/main.js",
  ".obsidian/./appearance.json",
  ".obsidian//appearance.json",
  "notes/.obsidian/plugins/evil/main.js",
  ".Obsidian\\appearance.json",
  ".obsidian.",
  ".trash",
  ".trash/old.md",
  "./.TRASH/old.md",
  "notes/.trash/old.md",
  // Leading-space segment, percent-encoded leading dot, and leading-dot combos
  // must normalize to the reserved names too (issue #406 review findings).
  " .obsidian/community-plugins.json",
  "%2eobsidian/appearance.json",
  " .trash/old.md",
  "%2etrash/old.md",
  "..obsidian/appearance.json",
];

describe("issue #406 reserved dot-directory guard", () => {
  it("rejects normalized .obsidian/.trash paths across host services and the dispatcher", async () => {
    const { vault, services, dispatcher, denied } = await makeHarness({
      "notes/a.md": "seed",
      ".obsidian/community-plugins.json": "[]",
    });
    const calls = {
      create: vi.spyOn(vault, "create"),
      modify: vi.spyOn(vault, "modify"),
      writeFileChecked: vi.spyOn(vault, "writeFileChecked"),
      rename: vi.spyOn(vault, "rename"),
      remove: vi.spyOn(vault, "remove"),
      createFolder: vi.spyOn(vault, "createFolder"),
      read: vi.spyOn(vault, "read"),
    };

    for (const path of RESERVED_PATHS) {
      expect(await services.readFile(path), `readFile ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await services.getBaseline(path), `getBaseline ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await services.createFile({ path, content: "{}" }), `createFile ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await services.modifyFile({ path, content: "{}" }), `modifyFile ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await services.deleteFile({ path }), `deleteFile ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await services.createFolder({ path }), `createFolder ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await services.renameFile({ oldPath: path, newPath: "notes/ok.md" }), `rename from ${path}`)
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await services.renameFile({ oldPath: "notes/a.md", newPath: path }), `rename to ${path}`)
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await dispatcher.handle("vault.write.create", { path, content: "{}" }), `dispatcher ${path}`)
        .toMatchObject({ ok: false, code: "INVALID_PATH" });
    }

    for (const spy of Object.values(calls)) expect(spy).not.toHaveBeenCalled();
    expect(denied).toHaveLength(0);
    expect(await vault.read(".obsidian/community-plugins.json")).toBe("[]");
    expect(await vault.read("notes/a.md")).toBe("seed");
  });

  it("rejects reserved paths in the guest facade before any RPC", async () => {
    const { api, calls } = await makeHarness({ "notes/a.md": "seed" });
    for (const path of RESERVED_PATHS) {
      expect(await api.read(path), `read ${path}`).toMatchObject({ ok: false, code: "INVALID_PATH" });
      expect(await api.getBaseline(path), `getBaseline ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.create(path, "{}"), `create ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.modify(path, "{}"), `modify ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.delete(path), `delete ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.createFolder(path), `createFolder ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.rename(path, "notes/ok.md"), `rename from ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.rename("notes/a.md", path), `rename to ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
    }
    expect(calls).toHaveLength(0);

    // Non-reserved paths that merely contain the reserved names as substrings remain usable.
    expect(await api.create("notes/.obsidian-notes/a.md", "ok")).toEqual({ ok: true });
    expect(await api.create("notes/my.trash/a.md", "ok")).toEqual({ ok: true });
  });

  it("blocks reserved paths in the composed iframe guest bootstrap before core.call", async () => {
    const fragment = buildPhase3GuestBridgeBootstrap({
      uiChannel: "c",
      effectivePermissions: ["vault.read", "vault.write"],
    });
    const call = vi.fn(async () => ({ ok: true }));
    const run = new Function(
      "core", "window", "globalThis", "geodeFacade", "resetGuest",
      `${fragment}\nreturn writeApi;`,
    ) as (
      core: unknown,
      win: unknown,
      globals: unknown,
      geodeFacade: unknown,
      resetGuest: unknown,
    ) => SandboxVaultWriteApi;
    const api = run(
      { call },
      { addEventListener: () => undefined },
      globalThis,
      {},
      () => undefined,
    );

    for (const path of RESERVED_PATHS) {
      expect(await api.create(path, "{}"), `bootstrap create ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.rename("notes/a.md", path), `bootstrap rename ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
      expect(await api.createFolder(path), `bootstrap createFolder ${path}`).toMatchObject({
        ok: false,
        code: "INVALID_PATH",
      });
    }
    expect(call).not.toHaveBeenCalled();
    expect(await api.create("notes/a.md", "ok")).toEqual({ ok: true });
    expect(call.mock.calls.map(([method]) => method)).toEqual(["ready", "vault.write.create"]);
  });
});
