/**
 * Prefs parse backward-compat tests: an old persisted blob that predates the
 * folder-mode fields must fall back to the folder defaults rather than keep
 * undefined/out-of-range values.
 */
import { describe, expect, it } from "vitest";
import {
  applyDensityPreset,
  DEFAULT_PREFS,
  GRAPH_DENSITY_PRESETS,
  GRAPH_RANGES,
  parseGraphPrefs,
} from "@features/graph/graphPrefs";

describe("graph prefs backward compatibility", () => {
  it("m-5: a blob without folder fields defaults mode→global, folderDepth→1, folderInternal→true", () => {
    const p = parseGraphPrefs(JSON.stringify({ mode: "global", depth: 1, showAll: false }));
    expect(p.mode).toBe("global");
    expect(p.folderDepth).toBe(1);
    expect(p.folderInternal).toBe(true);
  });

  it("clamps folderDepth to the 1–8 range (#271 widens the old 1–3 cap)", () => {
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: 0 })).folderDepth).toBe(1);
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: -2 })).folderDepth).toBe(1);
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: 9 })).folderDepth).toBe(8);
    expect(parseGraphPrefs(JSON.stringify({ folderDepth: 4 })).folderDepth).toBe(4);
  });

  it("defaults folderHideEmpty on and folderHidePseudo off for backward compatibility", () => {
    const old = parseGraphPrefs(JSON.stringify({ mode: "folder" }));
    expect(old.folderHideEmpty).toBe(true);
    expect(old.folderHidePseudo).toBe(false);
    const custom = parseGraphPrefs(JSON.stringify({ folderHideEmpty: false, folderHidePseudo: true }));
    expect(custom.folderHideEmpty).toBe(false);
    expect(custom.folderHidePseudo).toBe(true);
  });
});

describe("graph density presets (#323)", () => {
  it("balanced mirrors the DEFAULT_PREFS force + display values", () => {
    const b = GRAPH_DENSITY_PRESETS.balanced;
    expect(b.forces).toEqual(DEFAULT_PREFS.forces);
    expect(b.display.nodeSize).toBe(DEFAULT_PREFS.display.nodeSize);
    expect(b.display.linkThickness).toBe(DEFAULT_PREFS.display.linkThickness);
    expect(b.display.labelThreshold).toBe(DEFAULT_PREFS.display.labelThreshold);
  });

  it("every preset value stays inside the persisted slider ranges", () => {
    for (const preset of Object.values(GRAPH_DENSITY_PRESETS)) {
      expect(preset.forces.repel).toBeGreaterThanOrEqual(GRAPH_RANGES.repel.min);
      expect(preset.forces.repel).toBeLessThanOrEqual(GRAPH_RANGES.repel.max);
      expect(preset.forces.linkDistance).toBeGreaterThanOrEqual(GRAPH_RANGES.linkDistance.min);
      expect(preset.forces.linkDistance).toBeLessThanOrEqual(GRAPH_RANGES.linkDistance.max);
      expect(preset.display.nodeSize).toBeGreaterThanOrEqual(GRAPH_RANGES.nodeSize.min);
      expect(preset.display.nodeSize).toBeLessThanOrEqual(GRAPH_RANGES.nodeSize.max);
    }
  });

  it("compact clusters tighter than balanced, spacious spreads further", () => {
    expect(GRAPH_DENSITY_PRESETS.compact.forces.linkDistance).toBeLessThan(
      GRAPH_DENSITY_PRESETS.balanced.forces.linkDistance,
    );
    expect(GRAPH_DENSITY_PRESETS.spacious.forces.linkDistance).toBeGreaterThan(
      GRAPH_DENSITY_PRESETS.balanced.forces.linkDistance,
    );
    expect(GRAPH_DENSITY_PRESETS.compact.forces.repel).toBeLessThan(
      GRAPH_DENSITY_PRESETS.spacious.forces.repel,
    );
  });

  it("applyDensityPreset patches forces/display but keeps mode, filters and groups", () => {
    const base = parseGraphPrefs(
      JSON.stringify({
        mode: "folder",
        filters: { existingOnly: true, orphans: true },
        groups: [{ query: "x", color: "#123456" }],
      }),
    );
    const next = applyDensityPreset(base, "compact");
    expect(next.mode).toBe("folder");
    expect(next.filters).toEqual(base.filters);
    expect(next.groups).toEqual(base.groups);
    expect(next.forces.repel).toBe(GRAPH_DENSITY_PRESETS.compact.forces.repel);
    expect(next.display.nodeSize).toBe(GRAPH_DENSITY_PRESETS.compact.display.nodeSize);
    // untouched prefs keep their defaults/previous values
    expect(next.display.arrows).toBe(DEFAULT_PREFS.display.arrows);
  });
});
