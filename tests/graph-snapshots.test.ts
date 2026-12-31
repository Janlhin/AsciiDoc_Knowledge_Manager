/**
 * #324 P2: view snapshots — capture/restore payload, list management, name and
 * size protection, backward-compatible parsing of old/corrupt blobs.
 */
import { describe, expect, it } from "vitest";
import {
  createSnapshot,
  deleteSnapshot,
  parseSnapshots,
  renameSnapshot,
  sanitizeSnapshotName,
  captureSnapshotPrefs,
  SNAPSHOTS_MAX,
  SNAPSHOT_BLOB_MAX,
} from "@features/graph/graphSnapshots";
import { DEFAULT_PREFS } from "@features/graph/graphPrefs";

describe("captureSnapshotPrefs", () => {
  it("copies only the whitelisted view prefs", () => {
    const prefs = { ...DEFAULT_PREFS, mode: "local", depth: 3 } as typeof DEFAULT_PREFS;
    const snap = captureSnapshotPrefs(prefs);
    expect(snap.mode).toBe("local");
    expect(snap.depth).toBe(3);
    expect(snap.forces).toEqual(DEFAULT_PREFS.forces);
    expect(snap.filters).toEqual(DEFAULT_PREFS.filters);
    // no topology fields leak into the snapshot payload
    expect(snap).not.toHaveProperty("nodes");
    expect(snap).not.toHaveProperty("edges");
    expect(snap).not.toHaveProperty("transform");
  });

  it("returns deep copies so later prefs edits do not mutate the snapshot", () => {
    const snap = captureSnapshotPrefs(DEFAULT_PREFS);
    snap.forces.repel = 999;
    snap.filters.orphans = false;
    expect(DEFAULT_PREFS.forces.repel).not.toBe(999);
    expect(DEFAULT_PREFS.filters.orphans).toBe(true);
  });
});

describe("name sanitisation", () => {
  it("trims control chars, collapses whitespace and caps length", () => {
    expect(sanitizeSnapshotName("  Hello\t\nWorld  ")).toBe("Hello World");
    expect(sanitizeSnapshotName("a\u0001b\u007fc")).toBe("a b c");
    expect(sanitizeSnapshotName("x".repeat(200)).length).toBe(80);
    expect(sanitizeSnapshotName("   ")).toBe("");
  });
});

describe("createSnapshot", () => {
  it("adds a named snapshot with an id and timestamp", () => {
    const { list, snapshot } = createSnapshot([], "  Work view ", DEFAULT_PREFS);
    expect(list).toHaveLength(1);
    expect(snapshot.name).toBe("Work view");
    expect(snapshot.id).toBeTruthy();
    expect(typeof snapshot.createdAt).toBe("number");
  });

  it("rejects an empty name and refuses to exceed the cap", () => {
    const full = Array.from({ length: SNAPSHOTS_MAX }, (_, i) => ({
      id: `s${i}`,
      name: `v${i}`,
      createdAt: 1_700_000_000_000,
      prefs: captureSnapshotPrefs(DEFAULT_PREFS),
    }));
    const empty = createSnapshot(full, "   ", DEFAULT_PREFS);
    expect(empty.error).toBe("full");
    expect(empty.list).toHaveLength(SNAPSHOTS_MAX);
    const ok = createSnapshot([], "", DEFAULT_PREFS);
    expect(ok.error).toBe("full");
  });
});

describe("rename / delete", () => {
  const base = () =>
    [
      { id: "s1", name: "One", createdAt: 1, prefs: captureSnapshotPrefs(DEFAULT_PREFS) },
      { id: "s2", name: "Two", createdAt: 2, prefs: captureSnapshotPrefs(DEFAULT_PREFS) },
    ] as const;

  it("renames by id and ignores an empty name", () => {
    const next = renameSnapshot(base(), "s1", "  Renamed ");
    expect(next[0].name).toBe("Renamed");
    expect(renameSnapshot(base(), "s1", "  ")[0].name).toBe("One");
  });

  it("deletes by id", () => {
    expect(deleteSnapshot(base(), "s2").map((s) => s.id)).toEqual(["s1"]);
  });
});

describe("parseSnapshots backward compatibility", () => {
  it("returns [] for null / empty / corrupt JSON", () => {
    expect(parseSnapshots(null)).toEqual([]);
    expect(parseSnapshots("")).toEqual([]);
    expect(parseSnapshots("{not json")).toEqual([]);
  });

  it("accepts a legacy plain object without the version tag", () => {
    const legacy = JSON.stringify({
      snapshots: [
        { id: "x", name: "old", createdAt: 1, prefs: { ...DEFAULT_PREFS } },
      ],
    });
    const parsed = parseSnapshots(legacy);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].name).toBe("old");
  });

  it("drops malformed entries and keeps valid ones", () => {
    const raw = JSON.stringify({
      version: 1,
      snapshots: [
        { id: "ok", name: "Fine", createdAt: 5, prefs: { ...DEFAULT_PREFS } },
        { name: "no id", createdAt: 5, prefs: { ...DEFAULT_PREFS } },
        { id: "bad-time", name: "Bad", createdAt: "nope", prefs: { ...DEFAULT_PREFS } },
        { id: "no-prefs", name: "Missing" },
        { id: "bad-mode", name: "Mode", createdAt: 5, prefs: { ...DEFAULT_PREFS, mode: "sideways" } },
      ],
    });
    expect(parseSnapshots(raw).map((s) => s.id)).toEqual(["ok"]);
  });

  it("rejects an oversized blob outright", () => {
    const big = JSON.stringify({ version: 1, snapshots: [{ id: "a", name: "b", createdAt: 1, prefs: { ...DEFAULT_PREFS }, pad: "x".repeat(SNAPSHOT_BLOB_MAX) }] });
    expect(parseSnapshots(big)).toEqual([]);
  });

  it("fills defaults for a snapshot with partial nested prefs", () => {
    const raw = JSON.stringify({
      version: 1,
      snapshots: [{ id: "p", name: "Partial", createdAt: 1, prefs: { mode: "folder" } }],
    });
    const parsed = parseSnapshots(raw);
    expect(parsed[0].prefs.forces.repel).toBe(DEFAULT_PREFS.forces.repel);
    expect(parsed[0].prefs.filters.orphans).toBe(true);
  });

  it("#443: normalizes tampered field types via parseGraphPrefs so restore cannot poison forces/prefs", () => {
    const raw = JSON.stringify({
      version: 1,
      snapshots: [
        {
          id: "tampered",
          name: "Tampered",
          createdAt: 1,
          prefs: {
            ...DEFAULT_PREFS,
            depth: "three",
            folderDepth: null,
            outgoing: "no",
            forces: { ...DEFAULT_PREFS.forces, repel: "x", center: "bad", linkDistance: null },
            display: { ...DEFAULT_PREFS.display, nodeSize: "huge", arrows: "yes" },
            filters: { ...DEFAULT_PREFS.filters, statusFilter: "bogus", orphans: "false" },
            groups: [{ query: "a", color: "not-a-color" }],
            groupRules: [{ id: "r", kind: "unknown", query: 1, color: 2 }],
          },
        },
      ],
    });
    const parsed = parseSnapshots(raw);
    expect(parsed).toHaveLength(1);
    const p = parsed[0].prefs;
    expect(p.depth).toBe(1);
    expect(p.folderDepth).toBe(1);
    expect(p.outgoing).toBe(true);
    expect(p.forces).toEqual(DEFAULT_PREFS.forces);
    expect(p.display).toEqual(DEFAULT_PREFS.display);
    expect(p.filters).toEqual(DEFAULT_PREFS.filters);
    expect(p.groups).toEqual([]);
    // parseGraphPrefs' coerceRule normalizes the malformed rule to safe types
    expect(p.groupRules).toHaveLength(1);
    expect(p.groupRules[0]).toMatchObject({ id: "r", enabled: true, kind: "text", query: "" });
    expect(p.groupRules[0].color).toMatch(/^#[0-9a-fA-F]{6}/);
  });

  it("#443: keeps valid values and clamps out-of-range numbers", () => {
    const raw = JSON.stringify({
      version: 1,
      snapshots: [
        {
          id: "clamped",
          name: "Clamped",
          createdAt: 1,
          prefs: {
            mode: "local",
            depth: 99,
            forces: { ...DEFAULT_PREFS.forces, repel: 9999 },
            display: { ...DEFAULT_PREFS.display, arrows: true },
            filters: { ...DEFAULT_PREFS.filters, statusFilter: "broken" },
          },
        },
      ],
    });
    const p = parseSnapshots(raw)[0].prefs;
    expect(p.mode).toBe("local");
    expect(p.depth).toBe(5);
    expect(p.forces.repel).toBe(600);
    expect(p.display.arrows).toBe(true);
    expect(p.filters.statusFilter).toBe("broken");
  });
});
