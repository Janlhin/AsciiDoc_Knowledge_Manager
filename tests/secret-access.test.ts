// @vitest-environment jsdom
/** API-key unlock state is queried from the backend on every secret access. */
import { beforeEach, expect, it, vi } from "vitest";
import { secretDelete, secretExists, secretGet, secretSet } from "@core/llm/secrets";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function setTauri(enabled: boolean): void {
  const g = window as Record<string, unknown>;
  if (enabled) g.__TAURI_INTERNALS__ = {};
  else delete g.__TAURI_INTERNALS__;
}

beforeEach(() => {
  localStorage.clear();
  setTauri(false);
  invoke.mockReset();
});

it("uses localStorage without IPC outside Tauri", async () => {
  await secretSet("llm:openai", "browser-key");
  await expect(secretGet("llm:openai")).resolves.toBe("browser-key");
  await expect(secretExists("llm:openai")).resolves.toBe(true);
  await secretDelete("llm:openai");
  await expect(secretGet("llm:openai")).resolves.toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it("queries secret_is_unlocked on every access instead of caching an unlock", async () => {
  setTauri(true);
  invoke.mockImplementation((cmd: string) => {
    if (cmd === "secret_is_unlocked") return Promise.resolve(true);
    if (cmd === "secret_get") return Promise.resolve("key-1");
    throw new Error(`unexpected command ${cmd}`);
  });

  await expect(secretGet("llm:openai")).resolves.toBe("key-1");
  await expect(secretGet("llm:openai")).resolves.toBe("key-1");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "secret_is_unlocked")).toHaveLength(2);
  expect(invoke).not.toHaveBeenCalledWith("secret_unlock");
});

it("triggers a fresh native unlock after the backend relocks", async () => {
  setTauri(true);
  let unlocked = true;
  invoke.mockImplementation((cmd: string) => {
    if (cmd === "secret_is_unlocked") return Promise.resolve(unlocked);
    if (cmd === "secret_unlock") {
      unlocked = true;
      return Promise.resolve(true);
    }
    if (cmd === "secret_get") return Promise.resolve("key-2");
    throw new Error(`unexpected command ${cmd}`);
  });

  await expect(secretGet("llm:openai")).resolves.toBe("key-2");
  // Simulate the idle/window-close reset on the backend.
  unlocked = false;
  await expect(secretGet("llm:openai")).resolves.toBe("key-2");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "secret_unlock")).toHaveLength(1);
});

it("re-runs the unlock gate when a command reports that access is locked", async () => {
  setTauri(true);
  let gateCalls = 0;
  invoke.mockImplementation((cmd: string) => {
    if (cmd === "secret_is_unlocked") {
      gateCalls += 1;
      return Promise.resolve(gateCalls > 1);
    }
    if (cmd === "secret_unlock") return Promise.resolve(true);
    if (cmd === "secret_get") {
      if (gateCalls === 1) {
        return Promise.reject(
          new Error("secret_get: access is locked; confirm in the native dialog first"),
        );
      }
      return Promise.resolve("key-3");
    }
    throw new Error(`unexpected command ${cmd}`);
  });

  await expect(secretGet("llm:openai")).resolves.toBe("key-3");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "secret_unlock")).toHaveLength(1);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "secret_get")).toHaveLength(2);
});

it("does not re-trigger unlock for a keyring error that merely mentions locked", async () => {
  setTauri(true);
  invoke.mockImplementation((cmd: string) => {
    if (cmd === "secret_is_unlocked") return Promise.resolve(true);
    if (cmd === "secret_get") {
      return Promise.reject(new Error("secret_get: keyring credential is locked"));
    }
    throw new Error(`unexpected command ${cmd}`);
  });

  await expect(secretGet("llm:openai")).rejects.toThrow(
    "secret_get: keyring credential is locked",
  );
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "secret_unlock")).toHaveLength(0);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "secret_get")).toHaveLength(1);
});

it("throws when the native unlock is declined", async () => {
  setTauri(true);
  invoke.mockImplementation((cmd: string) => {
    if (cmd === "secret_is_unlocked") return Promise.resolve(false);
    if (cmd === "secret_unlock") return Promise.resolve(false);
    throw new Error(`unexpected command ${cmd}`);
  });

  await expect(secretGet("llm:openai")).rejects.toThrow(
    "Access to stored API keys was not approved",
  );
});
