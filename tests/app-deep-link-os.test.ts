// @vitest-environment jsdom
/**
 * Desktop OS deep-link bridge: launch replay and runtime events are read-only
 * `adkm://` only, so no OS-originated URI can reach the write-capable
 * `obsidian://` executor.
 */
import { describe, expect, it, vi } from "vitest";
import { Store } from "@core/store";
import {
  DEEP_LINK_EVENT,
  GET_CURRENT_COMMAND,
  installAppDeepLinkHandler,
} from "@features/editor/appDeepLink";

const { listen, invoke } = vi.hoisted(() => ({
  listen: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function makeApp(initialFiles: string[]) {
  const files = new Set(initialFiles);
  const opened: string[] = [];
  const created: string[] = [];
  const app = {
    vault: {
      fileExists: (path: string) => files.has(path),
      create: vi.fn(async (path: string, _content: string) => {
        created.push(path);
        files.add(path);
      }),
    },
    workspace: {
      getActiveFile: () => null,
      openFile: (path: string) => opened.push(path),
      requestSearch: vi.fn(),
    },
    metadata: {
      resolveLink: (target: string) => (files.has(target) ? target : null),
      revision: new Store(0),
    },
  };
  return { app: app as never, opened, created };
}

describe("installAppDeepLinkHandler", () => {
  it("delivers OS events and launch replay through the read-only adkm:// executor", async () => {
    listen.mockReset();
    invoke.mockReset();
    let emit: ((event: { payload: unknown }) => void) | undefined;
    listen.mockImplementation(async (_event: string, cb: (event: { payload: unknown }) => void) => {
      emit = cb;
      return () => {};
    });
    invoke.mockResolvedValue([
      "adkm://open?file=launch.adoc",
      "obsidian://new?name=Injected",
      "obsidian://open?file=launch.adoc",
    ]);

    const { app, opened, created } = makeApp(["launch.adoc", "runtime.adoc"]);
    await installAppDeepLinkHandler(app);

    expect(listen).toHaveBeenCalledTimes(1);
    expect(listen.mock.calls[0]?.[0]).toBe(DEEP_LINK_EVENT);
    expect(invoke).toHaveBeenCalledWith(GET_CURRENT_COMMAND);
    expect(opened).toEqual(["launch.adoc"]);

    emit?.({
      payload: [
        "adkm://open?file=runtime.adoc",
        "obsidian://new?name=InjectedRuntime",
        "obsidian://search?query=hello",
      ],
    });
    expect(opened).toEqual(["launch.adoc", "runtime.adoc"]);
    expect(created).toEqual([]);
  });
});
