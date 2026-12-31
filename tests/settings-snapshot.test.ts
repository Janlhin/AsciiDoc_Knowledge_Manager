// @vitest-environment jsdom
/**
 * Issue #386 — settings & workspace snapshot export/import + current-vault-only
 * layout reset. Strict whitelist, no secrets/tokens/absolute vault paths,
 * schema validation before any write, section-scoped import and one-click rollback.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LEGACY_WORKSPACE_KEY, workspaceStateKey } from "@core/workspaceKeys";
import {
  applySettingsSnapshot,
  CURRENT_VAULT_WORKSPACE_SLOT,
  exportSettingsSnapshot,
  resetCurrentVaultLayout,
  rollbackSettingsSnapshot,
  SNAPSHOT_FORMAT,
  SNAPSHOT_SECTIONS,
  SNAPSHOT_VERSION,
  SNAPSHOT_WHITELIST,
  validateSettingsSnapshot,
} from "@core/settingsSnapshot";

const VAULT = "C:\\Users\\ Alice\\Vault";
const OTHER_VAULT = "D:/Notes/Other";

const SECRET_KEYS = [
  "adkm.llm.secretIndex",
  "adkm.llm.secret.openai",
  "adkm.llm.providers",
  "adkm.llm.active",
  "adkm.backup",
  "adkm.gitBackup",
  "geode.plugins.trusted.v1",
  "geode.lastVaultPath",
  "geode.recentVaults",
] as const;

function seedSensitiveStorage(): void {
  localStorage.setItem("adkm.llm.secretIndex", JSON.stringify(["openai"]));
  localStorage.setItem("adkm.llm.secret.openai", "sk-super-secret");
  localStorage.setItem("adkm.llm.providers", JSON.stringify([{ apiKey: "sk-provider" }]));
  localStorage.setItem("adkm.llm.active", "openai");
  localStorage.setItem(
    "adkm.backup",
    JSON.stringify({ dir: VAULT, dirToken: "dir-grant-token-123", keep: 3 }),
  );
  localStorage.setItem("adkm.gitBackup", JSON.stringify({ dir: VAULT, dirToken: "git-token-456" }));
  localStorage.setItem("geode.plugins.trusted.v1", JSON.stringify({ [VAULT]: true }));
  localStorage.setItem("geode.lastVaultPath", VAULT);
  localStorage.setItem("geode.recentVaults", JSON.stringify([VAULT, OTHER_VAULT]));
  localStorage.setItem(workspaceStateKey(OTHER_VAULT), JSON.stringify({ fontSize: 21 }));
}

beforeEach(() => {
  localStorage.clear();
  seedSensitiveStorage();
});

afterEach(() => {
  localStorage.clear();
});

describe("whitelist (#386)", () => {
  it("never includes secrets, tokens, trust tables or absolute vault paths", () => {
    for (const key of SECRET_KEYS) {
      expect(SNAPSHOT_WHITELIST).not.toContain(key);
    }
    expect(SNAPSHOT_WHITELIST.some((k) => k.startsWith("geode.workspace.v2:"))).toBe(false);
    expect(SNAPSHOT_WHITELIST.some((k) => k.startsWith("adkm.llm."))).toBe(false);
    const allKeys = SNAPSHOT_SECTIONS.flatMap((s) => s.keys);
    expect(allKeys.sort()).toEqual([...SNAPSHOT_WHITELIST].sort());
    expect(new Set(SNAPSHOT_SECTIONS.map((s) => s.id)).size).toBe(SNAPSHOT_SECTIONS.length);
  });
});

describe("export (#386)", () => {
  it("exports whitelisted settings and the current vault layout without secrets or absolute paths", () => {
    localStorage.setItem("geode.accentColor", "#336699");
    localStorage.setItem("adkm.startupMode", "restore");
    localStorage.setItem("geode.graphPrefs", JSON.stringify({ mode: "local", depth: 2 }));
    localStorage.setItem(
      "geode.pluginProfiles.v1",
      JSON.stringify({ global: { bundles: ["default"], overrides: {} }, vaults: { [VAULT]: { bundles: null, overrides: {} } }, migrated: true }),
    );
    localStorage.setItem(
      workspaceStateKey(VAULT),
      JSON.stringify({ root: { kind: "leaf", id: "p1", tabs: [], activeTabId: null }, activePaneId: "p1", leftPanel: "explorer", rightPanel: "none", leftSidebarOpen: true, rightSidebarOpen: false, leftWidth: 260, rightWidth: 260, modal: null, theme: "dark", fontSize: 16 }),
    );

    const snapshot = exportSettingsSnapshot(VAULT);
    const json = JSON.stringify(snapshot);

    expect(snapshot.format).toBe(SNAPSHOT_FORMAT);
    expect(snapshot.version).toBe(SNAPSHOT_VERSION);
    expect(typeof snapshot.exportedAt).toBe("string");
    expect(snapshot.sections.appearance["geode.accentColor"]).toBe("#336699");
    expect(snapshot.sections.system["adkm.startupMode"]).toBe("restore");
    expect(snapshot.sections.graph["geode.graphPrefs"]).toContain('"mode":"local"');

    // current vault layout is exported under a neutral slot, never the absolute-path key
    expect(snapshot.sections.workspace[CURRENT_VAULT_WORKSPACE_SLOT]).toBeDefined();
    expect(json).not.toContain("geode.workspace.v2:");
    expect(json).not.toContain(CURRENT_VAULT_WORKSPACE_SLOT.slice(0, 0) + "C:\\");
    expect(json).not.toContain("Alice");
    expect(json).not.toContain(VAULT);
    expect(json).not.toContain(OTHER_VAULT);
    expect(json).not.toContain("sk-super-secret");
    expect(json).not.toContain("dir-grant-token-123");
    expect(json).not.toContain("git-token-456");
    expect(json).not.toContain("secretIndex");
    expect(json).not.toContain("dirToken");
    expect(json).not.toContain("geode.plugins.trusted.v1");

    // plugin profiles: global template only, no per-vault absolute-path keys
    const profiles = JSON.parse(snapshot.sections.plugins["geode.pluginProfiles.v1"]);
    expect(profiles.global).toEqual({ bundles: ["default"], overrides: {} });
    expect(profiles.vaults).toBeUndefined();

    // all exported keys are whitelisted
    for (const [sectionId, entries] of Object.entries(snapshot.sections)) {
      const def = SNAPSHOT_SECTIONS.find((s) => s.id === sectionId);
      expect(def).toBeDefined();
      for (const key of Object.keys(entries)) {
        expect([...def!.keys, ...(sectionId === "workspace" ? [CURRENT_VAULT_WORKSPACE_SLOT] : [])]).toContain(key);
      }
    }
  });

  it("skips whitelisted values that contain an absolute path or secret marker", () => {
    localStorage.setItem("geode.excludedFiles", "C:\\Users\\Alice\\private");
    localStorage.setItem("geode.accentColor", "#112233");
    const snapshot = exportSettingsSnapshot(null);
    expect(snapshot.sections.editor["geode.excludedFiles"]).toBeUndefined();
    expect(snapshot.sections.appearance["geode.accentColor"]).toBe("#112233");
    expect(JSON.stringify(snapshot)).not.toContain("Alice");
  });
});

describe("schema validation (#386)", () => {
  it("rejects malformed input and writes nothing to localStorage", () => {
    const before = { ...localStorage };
    const badInputs = [
      "not json",
      "[]",
      JSON.stringify({ format: "wrong", version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: {} }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 99, exportedAt: "2026-01-01T00:00:00Z", sections: {} }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: { unknown: {} } }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: { appearance: { "adkm.llm.secretIndex": "[]" } } }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: { appearance: { "geode.accentColor": 123 } } }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: { editor: { "geode.excludedFiles": "C:\\Users\\Alice\\x" } } }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: { graph: { "geode.graphPrefs": "not json" } } }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", sections: { workspace: { [CURRENT_VAULT_WORKSPACE_SLOT]: "not json" } } }),
      JSON.stringify({ format: SNAPSHOT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00Z", extra: true, sections: {} }),
    ];
    for (const text of badInputs) {
      const result = validateSettingsSnapshot(text);
      expect(result.ok, text).toBe(false);
    }
    expect({ ...localStorage }).toEqual(before);
  });

  it("accepts a valid exported snapshot round-trip", () => {
    localStorage.setItem("geode.accentColor", "#abcdef");
    const snapshot = exportSettingsSnapshot(VAULT);
    const validated = validateSettingsSnapshot(JSON.stringify(snapshot));
    expect(validated.ok).toBe(true);
    if (validated.ok) expect(validated.snapshot).toEqual(snapshot);
  });
});

describe("import & rollback (#386)", () => {
  it("imports only selected sections, preserves sensitive keys, and rolls back in one step", () => {
    localStorage.setItem("geode.accentColor", "#000000");
    localStorage.setItem("geode.spellcheck", "false");
    localStorage.setItem("geode.graphPrefs", JSON.stringify({ mode: "global" }));
    localStorage.setItem("geode.newKeyAddedByImport", "sender-only"); // not in whitelist → ignored
    const before = exportSettingsSnapshot(VAULT);
    const beforeRaw = { ...localStorage };

    const incoming = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      exportedAt: "2026-01-01T00:00:00.000Z",
      sections: {
        appearance: { "geode.accentColor": "#ff00ff", "geode.interfaceFont": "Fira Code" },
        editor: { "geode.spellcheck": "true" },
        graph: { "geode.graphPrefs": JSON.stringify({ mode: "local" }) },
      },
    };
    const validated = validateSettingsSnapshot(JSON.stringify(incoming));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    applySettingsSnapshot(validated.snapshot, ["appearance"], VAULT);
    expect(localStorage.getItem("geode.accentColor")).toBe("#ff00ff");
    expect(localStorage.getItem("geode.interfaceFont")).toBe("Fira Code");
    expect(localStorage.getItem("geode.spellcheck")).toBe("false");
    expect(localStorage.getItem("geode.graphPrefs")).toBe(JSON.stringify({ mode: "global" }));
    expect(localStorage.getItem("adkm.llm.secret.openai")).toBe("sk-super-secret");
    expect(localStorage.getItem("adkm.backup")).toContain("dir-grant-token-123");
    expect(localStorage.getItem("geode.plugins.trusted.v1")).toContain("Alice");
    expect(localStorage.getItem("geode.lastVaultPath")).toBe(VAULT);

    const after = exportSettingsSnapshot(VAULT);
    rollbackSettingsSnapshot(before, after, VAULT);
    expect(localStorage.getItem("geode.accentColor")).toBe("#000000");
    expect(localStorage.getItem("geode.interfaceFont")).toBeNull();
    expect({ ...localStorage }).toEqual(beforeRaw);
  });

  it("imports the current-vault workspace slot into the importing vault only", () => {
    const senderSnapshot = {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      exportedAt: "2026-01-01T00:00:00.000Z",
      sections: {
        workspace: {
          [CURRENT_VAULT_WORKSPACE_SLOT]: JSON.stringify({
            root: { kind: "leaf", id: "p1", tabs: [], activeTabId: null },
            activePaneId: "p1",
            leftPanel: "explorer",
            rightPanel: "none",
            leftSidebarOpen: true,
            rightSidebarOpen: false,
            leftWidth: 280,
            rightWidth: 260,
            modal: null,
            theme: "dark",
            fontSize: 18,
          }),
        },
      },
    };
    const validated = validateSettingsSnapshot(JSON.stringify(senderSnapshot));
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const targetVault = "E:/Imported/Vault";
    const before = exportSettingsSnapshot(targetVault);
    applySettingsSnapshot(validated.snapshot, ["workspace"], targetVault);
    const stored = JSON.parse(localStorage.getItem(workspaceStateKey(targetVault)) ?? "{}");
    expect(stored.fontSize).toBe(18);
    expect(localStorage.getItem(workspaceStateKey(OTHER_VAULT))).toContain('"fontSize":21');
    expect(JSON.stringify(localStorage)).not.toContain(VAULT);
    rollbackSettingsSnapshot(before, exportSettingsSnapshot(targetVault), targetVault);
    expect(localStorage.getItem(workspaceStateKey(targetVault))).toBeNull();
  });
});

describe("reset current vault layout (#386)", () => {
  it("removes only the active vault's layout key and can be rolled back", () => {
    localStorage.setItem(workspaceStateKey(VAULT), JSON.stringify({
      root: { kind: "leaf", id: "p1", tabs: [], activeTabId: null },
      activePaneId: "p1", leftPanel: "explorer", rightPanel: "none",
      leftSidebarOpen: true, rightSidebarOpen: false, leftWidth: 260, rightWidth: 260,
      modal: null, theme: "dark", fontSize: 20,
    }));
    localStorage.setItem(workspaceStateKey(OTHER_VAULT), JSON.stringify({ fontSize: 22 }));
    localStorage.setItem(LEGACY_WORKSPACE_KEY, JSON.stringify({ fontSize: 23 }));
    localStorage.setItem("geode.accentColor", "#abcdef");
    const before = exportSettingsSnapshot(VAULT);

    const removed = resetCurrentVaultLayout(VAULT);
    expect(removed).toContain('"fontSize":20');
    expect(localStorage.getItem(workspaceStateKey(VAULT))).toBeNull();
    expect(localStorage.getItem(workspaceStateKey(OTHER_VAULT))).toContain('"fontSize":22');
    expect(localStorage.getItem(LEGACY_WORKSPACE_KEY)).toContain('"fontSize":23');
    expect(localStorage.getItem("geode.accentColor")).toBe("#abcdef");

    rollbackSettingsSnapshot(before, exportSettingsSnapshot(VAULT), VAULT);
    expect(localStorage.getItem(workspaceStateKey(VAULT))).toContain('"fontSize":20');
  });
});
