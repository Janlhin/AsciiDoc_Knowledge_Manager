// @vitest-environment jsdom
/**
 * Issue #236 phase 3 batch 2.4: cross-frame UI handle table and release
 * protocol for sandboxed Obsidian-compatible plugins.
 *
 * Covers handle registration/update/release, per-instance namespace isolation,
 * disposeAll with no residual timers, callback timeout and error isolation,
 * non-cloneable payload rejection, explicit rejection of unbridged DOM APIs,
 * pure-data status bar / notice / panel round-trips, and idempotent release.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertStructuredCloneable,
  SANDBOX_UI_HANDLE_CONTRACT,
  SANDBOX_UI_MESSAGE_TYPE,
  SANDBOX_UI_METHOD_CAPABILITIES,
  SandboxUiHandleTable,
  SandboxUiProtocolError,
  SandboxUiTimeoutError,
  createSandboxUiServices,
  installSandboxUiApi,
  type SandboxUiApi,
  type SandboxUiDescription,
  type SandboxUiEnvelope,
  type SandboxUiServices,
} from "@compat/obsidian/sandboxUiBridge";

interface RenderedEntry {
  id: string;
  kind: string;
  description: SandboxUiDescription;
  dispose: ReturnType<typeof vi.fn>;
}

interface Pair {
  services: SandboxUiServices;
  table: SandboxUiHandleTable;
  guest: SandboxUiApi;
  geodeCall: ReturnType<typeof vi.fn>;
  status: Map<string, string>;
  rendered: RenderedEntry[];
  outgoing: SandboxUiEnvelope[];
  onError: ReturnType<typeof vi.fn>;
  onTimeout: ReturnType<typeof vi.fn>;
  guestOnError: ReturnType<typeof vi.fn>;
  guestOnTimeout: ReturnType<typeof vi.fn>;
}

function makePair(
  pluginId = "third-party.ui-tool",
  sharedTable?: SandboxUiHandleTable,
  extra: { callbackTimeoutMs?: number } = {},
): Pair {
  const status = new Map<string, string>();
  const rendered: RenderedEntry[] = [];
  const outgoing: SandboxUiEnvelope[] = [];
  const onError = vi.fn();
  const onTimeout = vi.fn();
  const guestOnError = vi.fn();
  const guestOnTimeout = vi.fn();
  const services = createSandboxUiServices({
    pluginId,
    table: sharedTable,
    setStatusBarItem: (id, text) => { status.set(id, text); },
    removeStatusBarItem: (id) => { status.delete(id); },
    renderUi: (id, kind, description) => {
      const entry: RenderedEntry = { id, kind, description, dispose: vi.fn() };
      rendered.push(entry);
      return () => {
        entry.dispose();
        const idx = rendered.indexOf(entry);
        if (idx >= 0) rendered.splice(idx, 1);
      };
    },
    postToGuest: (envelope) => { outgoing.push(envelope); },
    callbackTimeoutMs: extra.callbackTimeoutMs,
    onError,
    onTimeout,
  });
  const geodeCall = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    assertStructuredCloneable(params ?? null);
    const response = services.handleRequest(method, params);
    assertStructuredCloneable(response);
    if (!response.ok) {
      const err = new Error(response.error?.message ?? "request failed");
      err.name = response.error?.name ?? "Error";
      throw err;
    }
    return response.result;
  });
  const postResponse = (envelope: SandboxUiEnvelope): void => {
    outgoing.push(envelope);
    services.handleRequest("ui.timer.result", {
      fireId: envelope.id,
      ok: envelope.ok,
      error: envelope.error,
    });
  };
  const guest = installSandboxUiApi(
    { call: geodeCall },
    {
      channel: services.channel,
      callbackTimeoutMs: extra.callbackTimeoutMs,
      postResponse,
      onError: guestOnError,
      onTimeout: guestOnTimeout,
    },
  );
  return {
    services,
    table: services.handleTable,
    guest,
    geodeCall,
    status,
    rendered,
    outgoing,
    onError,
    onTimeout,
    guestOnError,
    guestOnTimeout,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("sandbox UI handle table", () => {
  it("registers, updates and releases status bar handles without duplicates", async () => {
    const pair = makePair();
    const id = await pair.guest.addStatusBarItem("ready");
    const scoped = `${pair.services.idPrefix}${id}`;

    expect(pair.status.get(scoped)).toBe("ready");
    expect(pair.table.size).toBe(1);
    expect(pair.table.get(scoped)).toEqual({
      id: scoped,
      kind: "status-bar",
      data: { text: "ready" },
    });

    await pair.guest.setStatusBarText(id, "syncing 3 notes");
    expect(pair.table.size).toBe(1);
    expect(pair.status.get(scoped)).toBe("syncing 3 notes");
    expect(pair.table.get(scoped)?.data).toEqual({ text: "syncing 3 notes" });
    expect(pair.geodeCall).toHaveBeenCalledTimes(2);

    await pair.guest.removeStatusBarItem(id);
    expect(pair.table.size).toBe(0);
    expect(pair.status.size).toBe(0);
    expect(pair.services.releaseHandle(scoped)).toBe(false);
  });

  it("isolates handle namespaces across instances sharing one table", () => {
    const table = new SandboxUiHandleTable("shared.owner");
    const a = createSandboxUiServices({ pluginId: "plugin.a", table });
    const b = createSandboxUiServices({ pluginId: "plugin.b", table });
    const handleA = a.setStatusBarText("item", "A");
    const handleB = b.setStatusBarText("item", "B");

    expect(handleA).toBe(`${a.idPrefix}item`);
    expect(handleB).toBe(`${b.idPrefix}item`);
    expect(handleA).not.toBe(handleB);
    expect(table.size).toBe(2);
    expect(a.listHandles().map((h) => h.id)).toEqual([handleA]);
    expect(b.listHandles().map((h) => h.id)).toEqual([handleB]);

    // A cannot release B's scoped handle even when it passes the raw id.
    expect(a.releaseHandle(handleB)).toBe(false);
    expect(b.listHandles()).toHaveLength(1);
    expect(a.disposeAll()).toBe(1);
    expect(b.listHandles()).toHaveLength(1);
    expect(table.releaseAll()).toBe(1);
    expect(table.size).toBe(0);
  });

  it("disposeAll releases every handle kind with no residual timers", async () => {
    vi.useFakeTimers();
    const pair = makePair();
    pair.services.setStatusBarText("sb", "status");
    pair.services.showNotice({ title: "Notice", text: "hello" }, 600000);
    pair.services.showPanel("panel", { title: "Panel", text: "read-only" });
    pair.services.registerView("view", { title: "View", text: "body" });
    pair.services.addSettingTab("settings", { title: "Settings", text: "options" });
    pair.services.registerInterval("timer", 20);
    expect(pair.table.size).toBe(6);

    const released = pair.services.disposeAll();
    expect(released).toBe(6);
    expect(pair.table.size).toBe(0);
    expect(pair.services.listHandles()).toEqual([]);
    expect(pair.status.size).toBe(0);
    expect(pair.rendered).toEqual([]);
    expect(pair.services.disposeAll()).toBe(0);

    pair.outgoing.length = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(pair.outgoing).toEqual([]);
  });

  it("rejects invalid ids, duplicate handles and handle-limit overflow", () => {
    const pair = makePair();
    const invalid = ["", " x", "x ", "sandbox:x", "a..b", "a\nb"];
    for (const id of invalid) {
      expect(() => pair.services.setStatusBarText(id, "text")).toThrowError(SandboxUiProtocolError);
    }
    expect(pair.table.size).toBe(0);

    pair.services.setStatusBarText("valid", "text");
    pair.services.registerInterval("dup", 50);
    expect(() => pair.services.registerInterval("dup", 50)).toThrowError(
      expect.objectContaining({ code: "INVALID_HANDLE" }),
    );
    for (let i = 0; i < SANDBOX_UI_HANDLE_CONTRACT.maxHandlesPerInstance - 2; i++) {
      pair.services.setStatusBarText(`extra:${i}`, "x");
    }
    expect(() => pair.services.setStatusBarText("overflow", "x")).toThrowError(
      expect.objectContaining({ code: "HANDLE_LIMIT" }),
    );
    expect(pair.table.size).toBe(SANDBOX_UI_HANDLE_CONTRACT.maxHandlesPerInstance);
    pair.services.disposeAll();
  });
});

describe("sandbox UI callback forwarding and isolation", () => {
  it("forwards timer callbacks with structured payload and isolates callback errors", async () => {
    vi.useFakeTimers();
    const pair = makePair();
    const seen: unknown[] = [];
    let calls = 0;
    const guestTimer = await pair.guest.registerInterval(
      (payload) => {
        seen.push(payload);
        if (++calls > 1) throw new Error("guest callback boom");
        return null;
      },
      25,
      { step: 1 },
    );
    const hostHandle = `${pair.services.idPrefix}${guestTimer}`;
    expect(pair.table.get(hostHandle)?.kind).toBe("timer");
    expect(pair.guest.pendingTimerCount).toBe(1);

    const envelopeFor = (fireId: string): SandboxUiEnvelope | undefined =>
      pair.outgoing.find((e) => e.id === fireId && e.method === "ui.timer.fire");
    const routeNextFire = async (): Promise<void> => {
      const fire = pair.outgoing.find((e) => e.method === "ui.timer.fire");
      if (!fire) return;
      expect(envelopeFor(fire.id)).toBe(fire);
      await pair.guest.handleMessage(fire);
    };

    await vi.advanceTimersByTimeAsync(25);
    await routeNextFire();
    expect(seen).toEqual([{ step: 1 }]);
    expect(pair.onError).not.toHaveBeenCalled();
    pair.outgoing.length = 0;

    await vi.advanceTimersByTimeAsync(25);
    await routeNextFire();
    expect(pair.onError).toHaveBeenCalledTimes(1);
    expect(pair.onError.mock.calls[0][0].message).toBe("guest callback boom");
    expect(pair.onTimeout).not.toHaveBeenCalled();

    await pair.guest.unregisterInterval(guestTimer);
    expect(pair.guest.pendingTimerCount).toBe(0);
    expect(pair.table.has(hostHandle)).toBe(false);
    pair.outgoing.length = 0;
    await vi.advanceTimersByTimeAsync(100);
    expect(pair.outgoing).toEqual([]);
  });

  it("enforces callback timeout on both guest and host sides", async () => {
    vi.useFakeTimers();
    const pair = makePair(undefined, undefined, { callbackTimeoutMs: 20 });
    const localTimer = await pair.guest.registerInterval(() => new Promise(() => undefined), 10000);

    const outcomePromise = pair.guest.handleTimerFire(localTimer, "f:guest", { ok: true });
    await vi.advanceTimersByTimeAsync(20);
    const guestOutcome = await outcomePromise;
    expect(guestOutcome.ok).toBe(false);
    expect(guestOutcome.error?.name).toBe(SandboxUiTimeoutError.name);
    expect(pair.guestOnTimeout).toHaveBeenCalledWith(localTimer, "f:guest");
    expect(pair.guestOnError.mock.calls[0][0]).toBeInstanceOf(SandboxUiTimeoutError);

    pair.services.registerInterval("host-timer", 20, { timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    await vi.advanceTimersByTimeAsync(20);
    expect(pair.onTimeout).toHaveBeenCalledWith(
      `${pair.services.idPrefix}host-timer`,
      expect.stringMatching(/^f:\d+$/),
    );
    expect(pair.outgoing.some((e) => e.method === "ui.timer.fire")).toBe(true);
    expect(pair.onError).toHaveBeenCalledTimes(1);
    expect(pair.onError.mock.calls[0][0]).toBeInstanceOf(SandboxUiTimeoutError);
    await pair.guest.disposeAll();
  });

  it("reports host-side timer result failures without throwing", async () => {
    vi.useFakeTimers();
    const pair = makePair();
    pair.services.registerInterval("t", 25);
    await vi.advanceTimersByTimeAsync(25);
    const fire = pair.outgoing.find((e) => e.method === "ui.timer.fire");
    expect(fire).toBeDefined();
    if (!fire) throw new Error("missing timer fire");

    expect(pair.services.notifyTimerResult(fire.id, false)).toBe(true);
    expect(pair.services.notifyTimerResult(fire.id, true)).toBe(false);
    expect(pair.services.notifyTimerResult("unknown", false)).toBe(false);

    await vi.advanceTimersByTimeAsync(25);
    const second = pair.outgoing.filter((e) => e.method === "ui.timer.fire")[1];
    expect(second).toBeDefined();
    expect(pair.services.handleRequest("ui.timer.result", {
      fireId: second.id,
      ok: false,
      error: { name: "Error", message: "host isolated" },
    })).toEqual({ ok: true, result: null });
    expect(pair.onError).toHaveBeenCalledTimes(2);
    expect(pair.onError.mock.calls[0][0].message).toBe("guest timer callback failed");
    expect(pair.onError.mock.calls[1][0].message).toBe("host isolated");
    pair.services.disposeAll();
  });

  it("requires a transport for timer callback forwarding", () => {
    const services = createSandboxUiServices({ pluginId: "no-transport" });
    expect(() => services.registerInterval("t", 50)).toThrowError(
      expect.objectContaining({ code: "TRANSPORT_UNAVAILABLE" }),
    );
    expect(services.listHandles()).toEqual([]);
  });
});

describe("sandbox UI boundary validation", () => {
  it("rejects non-cloneable payloads before any handle is created", async () => {
    const pair = makePair();
    const div = document.createElement("div");
    expect(() => pair.services.showNotice({ title: "x", text: "y", node: div } as unknown as SandboxUiDescription))
      .toThrowError(expect.objectContaining({ code: "NON_CLONEABLE_PAYLOAD" }));
    expect(() => pair.services.registerInterval("bad", 50, { payload: { fn: () => undefined } }))
      .toThrowError(expect.objectContaining({ code: "NON_CLONEABLE_PAYLOAD" }));
    expect(pair.services.handleRequest("ui.panel.set", { id: "p", description: { text: "ok", fn: () => 1 } }))
      .toEqual({ ok: false, error: expect.objectContaining({ name: "SandboxUiProtocolError" }) });

    await expect(pair.guest.showNotice(div as unknown as string)).rejects.toThrowError(
      expect.objectContaining({ code: "NON_CLONEABLE_PAYLOAD" }),
    );
    await expect(
      pair.guest.showPanel("p", { title: "t", text: "x", el: div } as unknown as SandboxUiDescription),
    ).rejects.toThrowError(expect.objectContaining({ code: "NON_CLONEABLE_PAYLOAD" }));
    expect(pair.table.size).toBe(0);
    expect(pair.geodeCall).not.toHaveBeenCalled();
  });

  it("rejects unbridged DOM construction APIs with observable protocol errors", () => {
    const pair = makePair();
    const blocked = [
      () => pair.guest.createEl("div"),
      () => pair.guest.createDiv({ text: "x" }),
      () => pair.guest.createSpan(),
      () => pair.guest.createFragment(),
      () => pair.guest.createSvg("svg"),
      () => pair.guest.addRibbonIcon("star", "Star", () => undefined),
      () => pair.guest.registerEditorSuggest({}),
      () => pair.guest.registerMarkdownPostProcessor(() => undefined),
    ];
    for (const invoke of blocked) {
      expect(invoke).toThrowError(SandboxUiProtocolError);
      try {
        invoke();
      } catch (err) {
        expect((err as SandboxUiProtocolError).code).toBe("UNBRIDGED_DOM_API");
      }
    }
    expect(pair.geodeCall).not.toHaveBeenCalled();
  });

  it("round-trips status bar, notice and read-only text panel as pure data", async () => {
    const pair = makePair();
    const statusId = await pair.guest.addStatusBarItem("idle");
    await pair.guest.showNotice("Saved note", 0);
    await pair.guest.showNotice("Default duration");
    await pair.guest.showPanel("panel:1", { title: "Summary", text: "line one" });
    await pair.guest.updatePanel("panel:1", { title: "Summary", text: "line two" });
    await pair.guest.registerView("my.view", { title: "My View", text: "body" });
    await pair.guest.addSettingTab("my.settings", { title: "My Settings", text: "settings body" });

    for (const call of pair.geodeCall.mock.calls) {
      assertStructuredCloneable(call[1]);
    }
    expect(pair.status.get(`${pair.services.idPrefix}${statusId}`)).toBe("idle");
    const panel = pair.rendered.find((r) => r.id === `${pair.services.idPrefix}panel:1`);
    expect(panel?.description).toEqual({ title: "Summary", text: "line two" });
    expect(pair.rendered.filter((r) => r.kind === "panel")).toHaveLength(1);
    expect(pair.rendered.filter((r) => r.kind === "notice").map((r) => r.description))
      .toEqual([{ title: "", text: "Saved note" }, { title: "", text: "Default duration" }]);
    expect(pair.rendered.find((r) => r.kind === "view")?.description)
      .toEqual({ title: "My View", text: "body" });
    expect(pair.rendered.find((r) => r.kind === "setting-tab")?.description)
      .toEqual({ title: "My Settings", text: "settings body" });
    expect(pair.table.get(`${pair.services.idPrefix}panel:1`)?.data)
      .toEqual({ title: "Summary", text: "line two" });
  });

  it("makes repeated releases idempotent across host and guest", async () => {
    const pair = makePair();
    await pair.guest.showPanel("panel:1", { title: "T", text: "content" });
    const scoped = `${pair.services.idPrefix}panel:1`;
    const entry = pair.rendered.find((r) => r.id === scoped);
    expect(entry).toBeDefined();

    await pair.guest.releaseHandle("panel:1");
    await pair.guest.releaseHandle("panel:1");
    expect(pair.services.releaseHandle(scoped)).toBe(false);
    expect(pair.services.removePanel("panel:1")).toBe(false);
    expect(pair.services.removeStatusBarItem("missing")).toBe(false);
    expect(entry?.dispose).toHaveBeenCalledTimes(1);
    expect(pair.table.size).toBe(0);

    await pair.guest.disposeAll();
    await pair.guest.disposeAll();
    expect(pair.services.disposeAll()).toBe(0);
  });

  it("exposes the capability map and handle contract for host composition", () => {
    expect(Object.keys(SANDBOX_UI_METHOD_CAPABILITIES).sort()).toEqual([
      "ui.disposeAll",
      "ui.handles.list",
      "ui.notice.show",
      "ui.panel.remove",
      "ui.panel.set",
      "ui.releaseHandle",
      "ui.settingTab.register",
      "ui.statusBar.remove",
      "ui.statusBar.setText",
      "ui.timer.register",
      "ui.timer.result",
      "ui.view.register",
    ]);
    for (const capability of Object.values(SANDBOX_UI_METHOD_CAPABILITIES)) {
      expect(capability).toBeNull();
    }
    assertStructuredCloneable(SANDBOX_UI_HANDLE_CONTRACT);
    expect(SANDBOX_UI_HANDLE_CONTRACT.messageType).toBe(SANDBOX_UI_MESSAGE_TYPE);
    expect(SANDBOX_UI_HANDLE_CONTRACT.idempotentRelease).toBe(true);

    const pair = makePair();
    expect(pair.services.handleRequest("ui.unknown", {})).toEqual({
      ok: false,
      error: expect.objectContaining({ name: "SandboxUiProtocolError" }),
    });
    expect(pair.services.handleRequest("ui.handles.list")).toEqual({ ok: true, result: [] });
  });

  it("cleans up the guest callback when timer registration fails", async () => {
    const pair = makePair();
    pair.geodeCall.mockImplementationOnce(async () => {
      throw new Error("host rejected");
    });
    await expect(pair.guest.registerInterval(() => undefined, 50)).rejects.toThrow("host rejected");
    expect(pair.guest.pendingTimerCount).toBe(0);

    const callsBefore = pair.geodeCall.mock.calls.length;
    await expect(
      pair.guest.registerInterval(() => undefined, 50, { fn: () => undefined }),
    ).rejects.toThrow(expect.objectContaining({ code: "NON_CLONEABLE_PAYLOAD" }));
    expect(pair.geodeCall.mock.calls.length).toBe(callsBefore);
    await expect(pair.guest.registerInterval(() => undefined, 1)).rejects.toThrow(
      "intervalMs must be between 16 and 60000",
    );
  });

  it("rolls back handle registration when a host render sink throws", () => {
    const services = createSandboxUiServices({
      pluginId: "failing.sink",
      renderUi: () => { throw new Error("renderer unavailable"); },
    });
    expect(() => services.showPanel("p", { title: "T", text: "x" }))
      .toThrow("renderer unavailable");
    expect(services.listHandles()).toEqual([]);
  });

  it("ignores foreign channel and malformed timer envelopes in guest dispatcher", async () => {
    const pair = makePair();
    const callback = vi.fn();
    await pair.guest.registerInterval(callback, 1000);
    const handleId = "timer:1";
    const base: SandboxUiEnvelope = {
      type: SANDBOX_UI_MESSAGE_TYPE,
      channel: pair.services.channel,
      id: "f:1",
      direction: "event",
      method: "ui.timer.fire",
      params: { handleId, fireId: "f:1", payload: { n: 1 } },
    };
    expect(await pair.guest.handleMessage({ ...base, channel: "other" })).toBe(false);
    expect(await pair.guest.handleMessage({ ...base, type: "other" })).toBe(false);
    expect(await pair.guest.handleMessage({ ...base, direction: "response" })).toBe(false);
    expect(await pair.guest.handleMessage({ ...base, method: "ui.unknown" })).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    expect(await pair.guest.handleMessage(base)).toBe(true);
    expect(callback).toHaveBeenCalledWith({ n: 1 });
    await pair.guest.disposeAll();
  });
});
