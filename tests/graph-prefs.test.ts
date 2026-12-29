/**
 * Prefs parse backward-compat tests: an old persisted blob that predates the
 * folder-mode fields must fall back to the folder defaults rather than keep
 * undefined/out-of-range values.
 */
import { describe, expect, it } from "vitest";
import { parseGraphPrefs } from "@features/graph/graphPrefs";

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
