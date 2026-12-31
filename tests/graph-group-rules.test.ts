/**
 * #324 P2: colour-group preset rules — parse/migrate, enable/disable, reorder,
 * delete, preset factories and the first-match-wins colour resolver. Pure rules
 * live in `src/features/graph/graphGroupRules.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  addRule,
  colorFromPicker,
  colorInputValue,
  defaultRules,
  genRuleId,
  makePresetRule,
  moveRule,
  parseGroupRules,
  removeRule,
  ruleColor,
  ruleMatches,
  toggleRule,
  updateRule,
  GROUP_RULES_MAX,
  type GraphGroupRule,
} from "@features/graph/graphGroupRules";

const NODE = {
  id: "notes/alpha.adoc",
  label: "Alpha",
  resolved: true,
  degree: 2,
};

describe("parseGroupRules", () => {
  it("migrates legacy R90 groups into path/text rules when the key is absent", () => {
    const migrated = parseGroupRules(undefined, [
      { query: "path:Design", color: "#e5534b" },
      { query: "alpha", color: "#539bf5" },
    ], false);
    expect(migrated).toHaveLength(2);
    expect(migrated[0].kind).toBe("path");
    expect(migrated[0].enabled).toBe(true);
    expect(migrated[1].kind).toBe("text");
    expect(migrated.map((r) => r.color)).toEqual(["#e5534b", "#539bf5"]);
  });

  it("does not reseed legacy groups when rules were explicitly cleared to []", () => {
    const cleared = parseGroupRules([], [
      { query: "path:Design", color: "#e5534b" },
    ], true);
    expect(cleared).toHaveLength(0);
  });

  it("drops malformed legacy groups (non-string query / bad colour)", () => {
    const migrated = parseGroupRules(undefined, [
      { query: 42 as unknown as string, color: "#e5534b" },
      { query: "ok", color: "red" },
      { query: "keep", color: "#3aa655" },
    ], false);
    expect(migrated.map((r) => r.query)).toEqual(["keep"]);
  });

  it("prefers the new groupRules blob and coerces invalid entries to defaults", () => {
    const rules = parseGroupRules([
      { id: "r1", enabled: false, kind: "orphan", query: "", color: "#e0b341" },
      { kind: "status", query: "broken", color: "#e06c75" },
      null,
      { kind: "bogus", query: "x", color: "#000000" },
    ]);
    expect(rules).toHaveLength(3);
    expect(rules[0].enabled).toBe(false);
    expect(rules[1].kind).toBe("status");
    expect(rules[2].kind).toBe("text");
  });

  it("caps the persisted rule count", () => {
    const many = Array.from({ length: GROUP_RULES_MAX + 5 }, (_, i) => ({
      id: `r${i}`,
      enabled: true,
      kind: "text" as const,
      query: `q${i}`,
      color: "#539bf5",
    }));
    expect(parseGroupRules(many)).toHaveLength(GROUP_RULES_MAX);
  });
});

describe("preset factories", () => {
  it("makes a path rule with a default colour", () => {
    const r = makePresetRule("path", "Design");
    expect(r.kind).toBe("path");
    expect(r.query).toBe("Design");
    expect(r.color).toBe("#e5534b");
  });

  it("status presets carry the bucket and a bucket colour", () => {
    const broken = makePresetRule("status", "broken");
    expect(broken.query).toBe("broken");
    expect(broken.color).toBe("#e06c75");
    const unresolved = makePresetRule("status", "unresolved");
    expect(unresolved.color).toBe("#8b7cf680");
    const fallback = makePresetRule("status", "nope");
    expect(fallback.query).toBe("resolved");
  });

  it("#447: unresolved preset colour is shown as #rrggbb in <input type=\"color\">", () => {
    const unresolved = makePresetRule("status", "unresolved");
    expect(unresolved.color).toBe("#8b7cf680");
    expect(colorInputValue(unresolved.color)).toBe("#8b7cf6");
    expect(colorInputValue("#e06c75")).toBe("#e06c75");
    expect(colorInputValue("#8B7CF680")).toBe("#8B7CF6");
    expect(colorInputValue("not-a-color")).toBe("#000000");
    expect(parseGroupRules([unresolved])[0].color).toBe("#8b7cf680");
  });

  it("#447: picking a new colour keeps the original rule's alpha digit pair", () => {
    const unresolved = makePresetRule("status", "unresolved");
    expect(colorFromPicker(unresolved.color, "#3aa655")).toBe("#3aa65580");
    // 6-digit originals stay 6-digit after a pick
    expect(colorFromPicker("#e06c75", "#3aa655")).toBe("#3aa655");
    // an uppercase 8-digit original keeps its alpha pair
    expect(colorFromPicker("#8B7CF680", "#3aa655")).toBe("#3aa65580");
    // a non-hex picker value is written back unchanged
    expect(colorFromPicker("#8b7cf680", "not-a-color")).toBe("not-a-color");
  });

  it("tag preset matches tag nodes by label fragment", () => {
    const r = makePresetRule("tag", "meta");
    expect(ruleMatches(r, { id: "tag:meta", label: "#meta", resolved: true, degree: 1 })).toBe(true);
    expect(ruleMatches(r, { id: "tag:note", label: "#note", resolved: true, degree: 1 })).toBe(false);
  });
});

describe("rule matching", () => {
  it("path matches a folder prefix (with or without path: prefix)", () => {
    const r = makePresetRule("path", "path:Design");
    expect(ruleMatches(r, { ...NODE, id: "Design/guide.adoc" })).toBe(true);
    expect(ruleMatches(r, { ...NODE, id: "Other/Design.adoc" })).toBe(false);
  });

  it("text matches the label case-insensitively", () => {
    const r = makePresetRule("text", "ALPHA");
    expect(ruleMatches(r, NODE)).toBe(true);
  });

  it("orphan matches degree-zero nodes only", () => {
    const r = makePresetRule("orphan");
    expect(ruleMatches(r, { ...NODE, degree: 0 })).toBe(true);
    expect(ruleMatches(r, { ...NODE, degree: 1 })).toBe(false);
  });

  it("status matches resolved / broken / unresolved buckets", () => {
    const broken = makePresetRule("status", "broken");
    const unresolvedIds = new Set(["g2"]);
    const brokenIds = new Set(["b"]);
    expect(ruleMatches(broken, { id: "b", label: "b", resolved: true, degree: 1, brokenIds })).toBe(true);
    const unres = makePresetRule("status", "unresolved");
    expect(ruleMatches(unres, { id: "ghost", label: "ghost", resolved: false, degree: 0 })).toBe(false);
    expect(ruleMatches(unres, { id: "g2", label: "g2", resolved: true, degree: 1, unresolvedIds })).toBe(true);
    const resolved = makePresetRule("status", "resolved");
    expect(ruleMatches(resolved, { id: "b", label: "b", resolved: true, degree: 1, brokenIds })).toBe(false);
    expect(ruleMatches(resolved, { ...NODE, resolved: true })).toBe(true);
    expect(ruleMatches(resolved, { ...NODE, resolved: false })).toBe(true);
  });

  it("disabled rules never match", () => {
    const r = { ...makePresetRule("text", "alpha"), enabled: false };
    expect(ruleMatches(r, NODE)).toBe(false);
  });
});

describe("ruleColor first-match-wins", () => {
  it("returns the first matching rule's colour, else default", () => {
    const rules: GraphGroupRule[] = [
      { id: "a", enabled: true, kind: "text", query: "zzz", color: "#111111" },
      { id: "b", enabled: true, kind: "text", query: "alpha", color: "#222222" },
    ];
    expect(ruleColor(rules, NODE, "#8b7cf6")).toBe("#222222");
    expect(ruleColor([], NODE, "#8b7cf6")).toBe("#8b7cf6");
  });
});

describe("management operations", () => {
  const seed = (): GraphGroupRule[] => [
    { id: "1", enabled: true, kind: "text", query: "a", color: "#111111" },
    { id: "2", enabled: true, kind: "text", query: "b", color: "#222222" },
    { id: "3", enabled: true, kind: "text", query: "c", color: "#333333" },
  ];

  it("addRule appends and respects the cap", () => {
    const next = addRule(seed(), { id: "4", enabled: true, kind: "text", query: "d", color: "#444444" });
    expect(next.map((r) => r.id)).toEqual(["1", "2", "3", "4"]);
  });

  it("updateRule patches one rule without touching others", () => {
    const next = updateRule(seed(), "2", { query: "bb", color: "#222299" });
    expect(next[1].query).toBe("bb");
    expect(next[1].color).toBe("#222299");
    expect(next[0].query).toBe("a");
  });

  it("toggleRule flips the enabled flag", () => {
    expect(toggleRule(seed(), "2", false)[1].enabled).toBe(false);
  });

  it("moveRule moves up and down and clamps at the ends", () => {
    expect(moveRule(seed(), "1", 1).map((r) => r.id)).toEqual(["2", "1", "3"]);
    expect(moveRule(seed(), "3", -1).map((r) => r.id)).toEqual(["1", "3", "2"]);
    expect(moveRule(seed(), "1", -1).map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(moveRule(seed(), "3", 1).map((r) => r.id)).toEqual(["1", "2", "3"]);
  });

  it("removeRule drops one rule", () => {
    expect(removeRule(seed(), "2").map((r) => r.id)).toEqual(["1", "3"]);
  });

  it("defaultRules is empty and ids are generated", () => {
    expect(defaultRules()).toEqual([]);
    expect(typeof genRuleId()).toBe("string");
  });
});
