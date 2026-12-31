/**
 * Issue #418 — deleting the last named workspace layout must persist the empty
 * `workspaces` map to `.obsidian/workspaces.json`, so the layout does not
 * resurrect on restart. The empty-in-memory guard must still protect against
 * transient init reads / unintended wipes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  WORKSPACES_CONFIG,
  deleteWorkspaceLayout,
  initWorkspaces,
  listWorkspaceNames,
  workspacesStore,
} from "@core/workspaces";
import type { Vault } from "@core/vault";

interface FakeVault extends Vault {
  config: Map<string, string>;
}

function makeVault(root: unknown = null): FakeVault {
  const config = new Map<string, string>();
  if (root !== null) config.set(WORKSPACES_CONFIG, JSON.stringify(root));
  const adapter = {
    readConfig: async (k: string) => config.get(k) ?? null,
    writeConfig: async (k: string, v: string) => {
      config.set(k, v);
    },
  };
  return { isOpen: true, adapter, config } as unknown as FakeVault;
}

const diskRoot = (vault: FakeVault): Record<string, unknown> | null => {
  const raw = vault.config.get(WORKSPACES_CONFIG);
  return raw === undefined ? null : (JSON.parse(raw) as Record<string, unknown>);
};

beforeEach(() => {
  workspacesStore.set({});
});

describe("workspaces persistence (issue #418)", () => {
  it("deleting the last layout empties workspaces on disk instead of resurrecting it", async () => {
    const vault = makeVault({
      active: "Default",
      workspaces: { only: { tabs: ["a.md"] } },
    });
    await initWorkspaces(vault);
    expect(listWorkspaceNames()).toEqual(["only"]);

    await deleteWorkspaceLayout(vault, "only");

    expect(listWorkspaceNames()).toEqual([]);
    expect(diskRoot(vault)).toEqual({ active: "Default", workspaces: {} });

    // restart: re-reading the config must not bring the deleted layout back
    workspacesStore.set({});
    await initWorkspaces(vault);
    expect(listWorkspaceNames()).toEqual([]);
  });

  it("deleting one of several layouts preserves the remaining layouts and sibling keys", async () => {
    const vault = makeVault({
      active: "Default",
      workspaces: { a: { id: 1 }, b: { id: 2 } },
    });
    await initWorkspaces(vault);

    await deleteWorkspaceLayout(vault, "a");

    expect(listWorkspaceNames()).toEqual(["b"]);
    expect(diskRoot(vault)).toEqual({
      active: "Default",
      workspaces: { b: { id: 2 } },
    });
  });

  it("does not wipe on-disk layouts when init failed and no layout was deleted", async () => {
    const vault = makeVault({
      active: "Default",
      workspaces: { a: { id: 1 }, b: { id: 2 } },
    });
    vi.spyOn(vault.adapter, "readConfig").mockRejectedValueOnce(
      new Error("transient read error"),
    );
    await initWorkspaces(vault);
    expect(listWorkspaceNames()).toEqual([]);

    await deleteWorkspaceLayout(vault, "missing");

    expect(diskRoot(vault)).toEqual({
      active: "Default",
      workspaces: { a: { id: 1 }, b: { id: 2 } },
    });
  });

  it("refuses to overwrite malformed JSON when deleting a layout", async () => {
    const vault = makeVault();
    vault.config.set(WORKSPACES_CONFIG, "{ malformed");
    await initWorkspaces(vault);
    workspacesStore.set({ stale: {} });

    await expect(deleteWorkspaceLayout(vault, "stale")).rejects.toThrow();
    expect(vault.config.get(WORKSPACES_CONFIG)).toBe("{ malformed");
  });
});
