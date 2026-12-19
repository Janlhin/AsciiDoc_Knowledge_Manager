// @vitest-environment jsdom
/**
 * B-01: external filesystem changes must be classified by the indexable set
 * (md/adoc/txt), not a hard-coded `.md` suffix.
 *
 *  - an existing `.adoc` / `.txt` edited outside the app emits
 *    `file:external-modified` (+ `file:modified`) so its open buffer reloads;
 *  - existing `.md` keeps the same behavior (no regression);
 *  - a brand-new `.adoc` still emits `file:created`;
 *  - the DocumentManager reloads the open buffer after the event lands.
 */
import { describe, expect, it } from "vitest";
import { EventBus } from "@core/events";
import { Vault, MemoryVaultAdapter } from "@core/vault";
import { DocumentManager } from "@core/documents";

const WATCH_EVENTS = [
  "file:external-modified",
  "file:modified",
  "file:created",
  "file:deleted",
] as const;

type WatchEventName = (typeof WATCH_EVENTS)[number];

function captureEvents(events: EventBus) {
  const seen: Record<WatchEventName, string[]> = {
    "file:external-modified": [],
    "file:modified": [],
    "file:created": [],
    "file:deleted": [],
  };
  for (const name of WATCH_EVENTS) {
    events.on(name, ({ path }) => seen[name].push(path));
  }
  return seen;
}

/** Pull the watcher callback installed by MemoryVaultAdapter.startWatch(). */
function fireWatch(paths: string[]): void {
  const g = globalThis as unknown as { __geodeFireWatch?: (paths: string[]) => void };
  if (!g.__geodeFireWatch) throw new Error("watcher callback is not installed");
  g.__geodeFireWatch(paths);
}

async function waitFor(pred: () => boolean, timeoutMs = 200): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function makeVault(seed: Record<string, string>) {
  const events = new EventBus();
  const adapter = new MemoryVaultAdapter(seed);
  const vault = new Vault(adapter, events);
  await vault.load();
  return { events, vault, adapter };
}

describe("B-01 external change classification", () => {
  it("existing .adoc edited externally emits external-modified + modified, not created", async () => {
    const { events, adapter } = await makeVault({ "note.adoc": "v1" });
    const seen = captureEvents(events);

    await adapter.writeFile("note.adoc", "v2");
    fireWatch(["note.adoc"]);
    await waitFor(() => seen["file:external-modified"].includes("note.adoc"));

    expect(seen["file:external-modified"]).toContain("note.adoc");
    expect(seen["file:modified"]).toContain("note.adoc");
    expect(seen["file:created"]).not.toContain("note.adoc");
  });

  it("existing .txt edited externally emits external-modified + modified, not created", async () => {
    const { events, adapter } = await makeVault({ "note.txt": "v1" });
    const seen = captureEvents(events);

    await adapter.writeFile("note.txt", "v2");
    fireWatch(["note.txt"]);
    await waitFor(() => seen["file:external-modified"].includes("note.txt"));

    expect(seen["file:external-modified"]).toContain("note.txt");
    expect(seen["file:modified"]).toContain("note.txt");
    expect(seen["file:created"]).not.toContain("note.txt");
  });

  it("existing .md keeps emitting external-modified + modified (no regression)", async () => {
    const { events, adapter } = await makeVault({ "note.md": "v1" });
    const seen = captureEvents(events);

    await adapter.writeFile("note.md", "v2");
    fireWatch(["note.md"]);
    await waitFor(() => seen["file:external-modified"].includes("note.md"));

    expect(seen["file:external-modified"]).toContain("note.md");
    expect(seen["file:modified"]).toContain("note.md");
    expect(seen["file:created"]).not.toContain("note.md");
  });

  it("a brand-new .adoc still emits file:created", async () => {
    const { events, adapter } = await makeVault({});
    const seen = captureEvents(events);

    await adapter.writeFile("new.adoc", "fresh");
    fireWatch(["new.adoc"]);
    await waitFor(() => seen["file:created"].includes("new.adoc"));

    expect(seen["file:created"]).toContain("new.adoc");
    expect(seen["file:external-modified"]).not.toContain("new.adoc");
    expect(seen["file:modified"]).not.toContain("new.adoc");
  });
});

describe("B-01 open buffer reload", () => {
  it("reloads an open .adoc buffer after the external change", async () => {
    const { events, vault, adapter } = await makeVault({ "note.adoc": "v1" });
    const manager = new DocumentManager(vault, events);
    const handle = await manager.acquire("note.adoc");
    expect(handle.getText()).toBe("v1");

    await adapter.writeFile("note.adoc", "v2");
    fireWatch(["note.adoc"]);
    await waitFor(() => handle.getText() === "v2");

    expect(handle.getText()).toBe("v2");
    handle.release();
  });

  it("reloads an open .txt buffer after the external change", async () => {
    const { events, vault, adapter } = await makeVault({ "note.txt": "v1" });
    const manager = new DocumentManager(vault, events);
    const handle = await manager.acquire("note.txt");
    expect(handle.getText()).toBe("v1");

    await adapter.writeFile("note.txt", "v2");
    fireWatch(["note.txt"]);
    await waitFor(() => handle.getText() === "v2");

    expect(handle.getText()).toBe("v2");
    handle.release();
  });
});
