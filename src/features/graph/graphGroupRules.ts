/**
 * #324 P2: colour-group preset rules + management.
 *
 * A rule extends the legacy R90 `{ query, color }` pair with a rule `kind`, an
 * enabled flag and a stable id. Kinds cover the preset rules the graph view
 * exposes:
 *
 *  - `path`:     top-level / any-folder prefix match on the node id (`path:Folder`
 *                or bare folder name), mirrors the legacy `path:` query.
 *  - `tag`:      match a tag node (`tag:` id prefix) by its `#tag` label.
 *  - `status`:   match nodes by the three-state verdict bucket carried on their
 *                incident edges (`resolved` / `broken` / `unresolved`).
 *  - `orphan`:   match nodes with degree 0.
 *  - `text`:     bare case-insensitive substring match on the node label (legacy).
 *
 * Pure + unit-testable; persistence lives in `graphPrefs.ts`. Backward compat:
 * a prefs blob that only carries the legacy `groups: [{ query, color }]` array
 * is migrated into `text`/`path` rules on parse.
 */
import { TAG_PREFIX, type GraphGroup } from "./graphPrefs";

export type GroupRuleKind = "path" | "tag" | "status" | "orphan" | "text";

/** Three-state bucket shared with the edge filter / shortest-path code. */
export type GroupStatusBucket = "resolved" | "broken" | "unresolved";

export interface GraphGroupRule {
  /** Stable id (survives edits/reorder); generated on migration / add. */
  id: string;
  /** Disabled rules are kept in the list but never applied while off. */
  enabled: boolean;
  kind: GroupRuleKind;
  /**
   * Match text. For `path`/`text`/`tag` this is the folder/tag/label fragment;
   * for `status` it is the bucket (`resolved` | `broken` | `unresolved`);
   * unused for `orphan`.
   */
  query: string;
  /** `#rrggbb` (or `#rrggbbaa` for the semi-transparent `unresolved` preset) fill colour. */
  color: string;
}

/** Node context the matcher needs; resolved from the rendered graph state. */
export interface RuleNodeContext {
  id: string;
  label: string;
  resolved: boolean;
  degree: number;
  /** Ids incident to a broken edge (status=broken rule). */
  brokenIds?: ReadonlySet<string>;
  /** Ids incident to an unresolved edge (status=unresolved rule). */
  unresolvedIds?: ReadonlySet<string>;
}

export const GROUP_RULE_KINDS: readonly GroupRuleKind[] = [
  "path",
  "tag",
  "status",
  "orphan",
  "text",
];

const STATUS_BUCKETS: readonly GroupStatusBucket[] = ["resolved", "broken", "unresolved"];

/** Upper bound on persisted rules, mirroring the legacy groups cap (24). */
export const GROUP_RULES_MAX = 24;

const HEX_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

/**
 * `#447`: `<input type="color">` only accepts `#rrggbb`, so an 8-digit rule
 * colour (`#8b7cf680` for the `unresolved` preset) would be rejected and shown
 * as black. Crop to the first 7 characters for the picker while the rule keeps
 * its full alpha for node rendering.
 */
export function colorInputValue(color: string): string {
  return HEX_RE.test(color) ? color.slice(0, 7) : "#000000";
}

/**
 * #447: persist the colour picker's new value back onto a rule. The picker
 * only emits `#rrggbb`; if the original rule colour carried an alpha digit
 * pair (`#rrggbbaa`, e.g. the semi-transparent `unresolved` preset), keep
 * those two alpha digits so the preset's semi-transparent semantics survive
 * a colour change instead of being reset to opaque.
 */
export function colorFromPicker(original: string, picked: string): string {
  const alpha = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})$/.exec(original)?.[1];
  if (alpha && /^#[0-9a-fA-F]{6}$/.test(picked)) {
    return `${picked}${alpha}`;
  }
  return picked;
}

/** Default fill colour per preset kind (status presets pick their bucket colour). */
const PRESET_COLORS: Record<GroupRuleKind, string> = {
  path: "#e5534b",
  tag: "#3aa655",
  status: "#8b7cf6",
  orphan: "#e0b341",
  text: "#539bf5",
};

let ruleSeq = 0;

/** Generate a stable-ish rule id. Test can pass an explicit id instead. */
export function genRuleId(): string {
  ruleSeq += 1;
  return `rule-${Date.now().toString(36)}-${ruleSeq.toString(36)}`;
}

/** Normalise a folder fragment: strip a leading `path:` prefix and slashes. */
function folderFragment(query: string): string {
  const q = query.trim();
  return (q.startsWith("path:") ? q.slice(5) : q).replace(/^\/+|\/+$/g, "").trim();
}

/** Does one enabled rule match the node? Pure; does not mutate input. */
export function ruleMatches(rule: GraphGroupRule, node: RuleNodeContext): boolean {
  if (!rule.enabled) return false;
  const q = rule.query.trim();
  switch (rule.kind) {
    case "path": {
      if (!q) return false;
      const folder = folderFragment(q);
      return folder !== "" && node.id.startsWith(folder + "/");
    }
    case "tag": {
      if (!q) return false;
      if (!node.id.startsWith(TAG_PREFIX)) return false;
      const label = node.label.replace(/^#/, "").toLowerCase();
      return label.includes(q.toLowerCase());
    }
    case "status": {
      const bucket = q as GroupStatusBucket;
      if (bucket === "resolved") {
        return !(node.brokenIds?.has(node.id)) && !(node.unresolvedIds?.has(node.id));
      }
      if (bucket === "broken") return node.brokenIds?.has(node.id) ?? false;
      if (bucket === "unresolved") return node.unresolvedIds?.has(node.id) ?? false;
      return false;
    }
    case "orphan":
      return node.degree === 0;
    case "text":
    default: {
      if (!q) return false;
      return node.label.toLowerCase().includes(q.toLowerCase());
    }
  }
}

/**
 * First enabled rule whose predicate matches wins; else `defaultColor`.
 * Mirrors the legacy `nodeGroupColor` first-match-wins semantics.
 */
export function ruleColor(
  rules: readonly GraphGroupRule[],
  node: RuleNodeContext,
  defaultColor: string,
): string {
  for (const rule of rules) {
    if (ruleMatches(rule, node)) return rule.color;
  }
  return defaultColor;
}

/** Validate + coerce one raw rule entry; returns null when malformed. */
function coerceRule(raw: unknown): GraphGroupRule | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = GROUP_RULE_KINDS.includes(r.kind as GroupRuleKind)
    ? (r.kind as GroupRuleKind)
    : "text";
  const color = typeof r.color === "string" && HEX_RE.test(r.color) ? r.color : PRESET_COLORS[kind];
  const query = typeof r.query === "string" ? r.query : "";
  const id = typeof r.id === "string" && r.id.trim() ? r.id : genRuleId();
  return {
    id,
    enabled: r.enabled !== false,
    kind,
    query,
    color,
    // status rules always carry a valid bucket; a stray value falls back to resolved.
    ...(kind === "status" && !STATUS_BUCKETS.includes(query as GroupStatusBucket)
      ? { query: "resolved" as GroupStatusBucket }
      : {}),
  };
}

/**
 * Parse a persisted `groupRules` blob. Falls back to migrating the legacy
 * `groups` array only when the new field is **absent** (an explicit empty array
 * means the user cleared the rules and must not be resurrected on reload). Any
 * corrupt entry is dropped; the list is capped at {@link GROUP_RULES_MAX}.
 */
export function parseGroupRules(
  raw: unknown,
  legacyGroups?: readonly GraphGroup[],
  present = true,
): GraphGroupRule[] {
  const fromNew = Array.isArray(raw) ? raw : [];
  if (present) {
    return fromNew
      .map((r) => coerceRule(r))
      .filter((r): r is GraphGroupRule => r !== null)
      .slice(0, GROUP_RULES_MAX);
  }
  // Backward compat: legacy R90 groups migrate to simple path/text rules.
  if (Array.isArray(legacyGroups)) {
    return legacyGroups
      .filter(
        (g): g is GraphGroup =>
          !!g && typeof g.query === "string" && HEX_RE.test(g.color),
      )
      .map((g, i) => ({
        id: `legacy-${i}`,
        enabled: true,
        kind: g.query.trim().startsWith("path:") ? ("path" as const) : ("text" as const),
        query: g.query,
        color: g.color,
      }))
      .slice(0, GROUP_RULES_MAX);
  }
  return [];
}

/** Build a preset rule for a kind (status presets take the bucket as query). */
export function makePresetRule(kind: GroupRuleKind, query = ""): GraphGroupRule {
  const statusBucket = STATUS_BUCKETS.includes(query as GroupStatusBucket)
    ? (query as GroupStatusBucket)
    : null;
  return {
    id: genRuleId(),
    enabled: true,
    kind,
    query: kind === "status" ? statusBucket ?? "resolved" : query,
    color:
      kind === "status" && statusBucket === "broken"
        ? "#e06c75"
        : kind === "status" && statusBucket === "unresolved"
          ? "#8b7cf680"
          : PRESET_COLORS[kind],
  };
}

/** Append a rule (no-op when at the cap). Returns the next list. */
export function addRule(rules: readonly GraphGroupRule[], rule: GraphGroupRule): GraphGroupRule[] {
  if (rules.length >= GROUP_RULES_MAX) return [...rules];
  return [...rules, rule];
}

/** Patch one rule by id (no-op when unknown). Returns the next list. */
export function updateRule(
  rules: readonly GraphGroupRule[],
  id: string,
  patch: Partial<Omit<GraphGroupRule, "id">>,
): GraphGroupRule[] {
  return rules.map((r) => (r.id === id ? { ...r, ...patch, id: r.id } : r));
}

/** Toggle one rule's enabled flag. */
export function toggleRule(
  rules: readonly GraphGroupRule[],
  id: string,
  enabled: boolean,
): GraphGroupRule[] {
  return updateRule(rules, id, { enabled });
}

/** Move a rule up (`dir = -1`) or down (`dir = 1`) in the order. */
export function moveRule(
  rules: readonly GraphGroupRule[],
  id: string,
  dir: -1 | 1,
): GraphGroupRule[] {
  const from = rules.findIndex((r) => r.id === id);
  if (from < 0) return [...rules];
  const to = from + dir;
  if (to < 0 || to >= rules.length) return [...rules];
  const next = [...rules];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Remove one rule by id. */
export function removeRule(rules: readonly GraphGroupRule[], id: string): GraphGroupRule[] {
  return rules.filter((r) => r.id !== id);
}

/** Reset to the built-in default (no active preset rules; zero regression). */
export function defaultRules(): GraphGroupRule[] {
  return [];
}
