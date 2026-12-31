// @vitest-environment jsdom
/**
 * Guest bridge bootstrap disposal contract: in-flight vault, network and UI
 * RPCs must settle with DISPOSED when `bridgeDisposePending()` runs.
 */
import { describe, expect, it } from "vitest";
import { buildSandboxDocument, SANDBOX_MESSAGE_TYPE } from "@core/pluginSandbox";
import { buildPhase3GuestBridgeBootstrap } from "@compat/obsidian/sandboxGuestBridgeBootstrap";
import { SANDBOX_NETWORK_ERROR_CODES } from "@compat/obsidian/sandboxNetworkBridge";

const CHANNEL = "issue-457-guest";
const EFFECTIVE = ["vault.read", "vault.write", "network", "clipboard"];

interface GuestSim {
  geode: Record<string, any>;
  deliver(data: unknown): void;
}

interface Harness {
  guest: GuestSim;
  requests: string[];
  startPendingCalls(): {
    write: Promise<unknown>;
    network: Promise<unknown>;
    ui: Promise<unknown>;
  };
}

function settled(promise: Promise<unknown>) {
  return promise.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
}

function makeHarness(): Harness {
  const srcdoc = buildSandboxDocument({
    channel: CHANNEL,
    timeoutMs: 10000,
    guestBridgeBootstrap: buildPhase3GuestBridgeBootstrap({
      uiChannel: "sandbox:issue-457:ui:channel",
      effectivePermissions: EFFECTIVE,
    }),
  });
  const scripts = [...srcdoc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  if (scripts.length < 1) throw new Error("expected bootstrap script");
  const listeners: Array<(event: { source: unknown; data: unknown }) => void> = [];
  const requests: string[] = [];
  const fakeParent = {
    postMessage: (data: unknown) => {
      const envelope = data as Record<string, unknown>;
      if (envelope.direction === "request" && typeof envelope.method === "string") {
        requests.push(envelope.method);
      }
      if (envelope.method === "ready" && envelope.direction === "request") {
        guest.deliver({
          type: SANDBOX_MESSAGE_TYPE,
          channel: CHANNEL,
          id: envelope.id,
          direction: "response",
          ok: true,
          result: { effective: EFFECTIVE },
        });
      }
    },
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
  const guest: GuestSim = {
    geode: scope["geode"] as Record<string, any>,
    deliver(data: unknown) {
      for (const cb of listeners) cb({ source: fakeParent, data });
    },
  };
  return {
    guest,
    requests,
    startPendingCalls() {
      const geode = guest.geode;
      return {
        write: settled(geode["vault"].create("notes/a.md", "= A")),
        network: settled(geode["network"].requestUrl("https://example.test/a")),
        ui: settled(geode["ui"].showNotice("hello")),
      };
    },
  };
}

describe("guest bridge disposal of pending RPCs", () => {
  it("rejects in-flight vault, network and UI calls on guest.dispose", async () => {
    const h = makeHarness();
    const pending = h.startPendingCalls();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.requests).toContain("vault.write.create");
    expect(h.requests).toContain("requestUrl");
    expect(h.requests).toContain("ui.notice.show");

    h.guest.deliver({
      type: SANDBOX_MESSAGE_TYPE,
      channel: CHANNEL,
      id: "dispose",
      direction: "request",
      method: "guest.dispose",
    });

    const [write, network, ui] = await Promise.all([pending.write, pending.network, pending.ui]);
    expect(write.status).toBe("rejected");
    expect((write.reason as Error).name).toBe(SANDBOX_NETWORK_ERROR_CODES.DISPOSED);
    expect(network.status).toBe("rejected");
    expect((network.reason as Error).name).toBe(SANDBOX_NETWORK_ERROR_CODES.DISPOSED);
    expect(ui.status).toBe("rejected");
    expect((ui.reason as Error & { code?: string }).name).toBe("SandboxUiProtocolError");
    expect((ui.reason as Error & { code?: string }).code).toBe("DISPOSED");
  });

  it("rejects pending calls when the guest vault API is disposed", async () => {
    const h = makeHarness();
    const pending = h.startPendingCalls();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.requests).toContain("vault.write.create");

    h.guest.geode["vault"].dispose();

    const [write, network, ui] = await Promise.all([pending.write, pending.network, pending.ui]);
    expect((write.reason as Error).name).toBe(SANDBOX_NETWORK_ERROR_CODES.DISPOSED);
    expect((network.reason as Error).name).toBe(SANDBOX_NETWORK_ERROR_CODES.DISPOSED);
    expect((ui.reason as Error & { code?: string }).code).toBe("DISPOSED");
  });
});
