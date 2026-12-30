// @vitest-environment jsdom
/**
 * Backup baseline manifest: change detection against the previous snapshot.
 *
 * Pure classification only — no vault, no Tauri. Pins added / modified /
 * removed / unchanged, the chain link, and manifest serialization roundtrip.
 */
import { describe, expect, it } from "vitest";
import {
  buildManifest,
  parseManifest,
  serializeManifest,
  type FileSnapshot,
} from "@core/backup/backupManifest";

const snap = (path: string, mtime: number, size: number): FileSnapshot => ({ path, mtime, size });

describe("buildManifest diff", () => {
  it("classifies every file as added against an empty baseline", () => {
    const current = [snap("a.md", 1000, 12), snap("b.md", 1000, 30)];
    const { manifest, diff } = buildManifest(current, null, 1700000000000, null);
    expect(diff.added).toEqual(["a.md", "b.md"]);
    expect(diff.modified).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.unchanged).toEqual([]);
    expect(Object.keys(manifest.files)).toEqual(["a.md", "b.md"]);
    expect(manifest.previous).toBeNull();
  });

  it("keeps an unchanged fingerprint in the unchanged bucket", () => {
    const prev = buildManifest([snap("a.md", 1000, 12)], null, 1600000000000, null).manifest;
    const { diff } = buildManifest([snap("a.md", 1000, 12)], prev, 1700000000000, "adkm-backup-x.zip");
    expect(diff.unchanged).toEqual(["a.md"]);
    expect(diff.modified).toEqual([]);
  });

  it("flags a changed mtime or size as modified", () => {
    const prev = buildManifest([snap("a.md", 1000, 12), snap("b.md", 2000, 40)], null, 1600000000000, null).manifest;
    const { diff } = buildManifest(
      [snap("a.md", 1001, 12), snap("b.md", 2000, 41)],
      prev,
      1700000000000,
      null,
    );
    expect(diff.modified).toEqual(["a.md", "b.md"]);
  });

  it("reports files present before but gone now as removed", () => {
    const prev = buildManifest([snap("a.md", 1000, 12), snap("gone.md", 1000, 5)], null, 1600000000000, null).manifest;
    const { diff } = buildManifest([snap("a.md", 1000, 12)], prev, 1700000000000, null);
    expect(diff.removed).toEqual(["gone.md"]);
  });

  it("classifies a mixed change set in one pass", () => {
    const prev = buildManifest(
      [snap("kept.md", 1000, 8), snap("edited.md", 1000, 9), snap("deleted.md", 1000, 3)],
      null,
      1600000000000,
      null,
    ).manifest;
    const current = [
      snap("kept.md", 1000, 8),
      snap("edited.md", 1002, 11),
      snap("new.md", 1000, 4),
    ];
    const { diff } = buildManifest(current, prev, 1700000000000, "adkm-backup-x.zip");
    expect(diff.added).toEqual(["new.md"]);
    expect(diff.modified).toEqual(["edited.md"]);
    expect(diff.removed).toEqual(["deleted.md"]);
    expect(diff.unchanged).toEqual(["kept.md"]);
  });
});

describe("manifest serialization", () => {
  it("roundtrips through JSON", () => {
    const { manifest } = buildManifest([snap("a.md", 1000, 12)], null, 1700000000000, "adkm-backup-x.zip");
    const parsed = parseManifest(serializeManifest(manifest));
    expect(parsed).toEqual(manifest);
  });

  it("returns null for missing or corrupt text", () => {
    expect(parseManifest("")).toBeNull();
    expect(parseManifest("{not json")).toBeNull();
    expect(parseManifest(JSON.stringify({ version: 2, files: {} }))).toBeNull();
  });
});
