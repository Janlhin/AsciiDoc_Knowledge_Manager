/**
 * T-046 文档规范体检 — pure rule engine.
 *
 * No I/O, no app singletons: every dependency (link resolution, configuration)
 * is injected. That keeps the six checks unit-testable and lets T-047 reuse the
 * very same rule set as prompt context for AI proofreading.
 *
 * The six original checks (TASKS.adoc T-046):
 *   1. terminology        — inconsistent term variants (configurable glossary)
 *   2. broken-link        — wikilink / xref that resolves to no file
 *   3. heading-skip       — heading level jumps more than one level
 *   4. frontmatter-missing— required frontmatter fields absent
 *   5. structure          — H1 count / first-heading-level conventions
 *   6. punctuation        — halfwidth punctuation inside Chinese prose
 *
 * T-045 adds the two Docs-as-Code reference checks, which need the vault's path
 * list (`env.files`) and therefore stay silent when it is not supplied:
 *   7. broken-xref        — AsciiDoc xref / <<path>> with no resolvable target
 *   8. broken-include     — missing include:: target, or an include cycle
 *
 * Scanning uses the same masking as the index parser (frontmatter + code
 * regions blanked) so matches keep stable offsets and never fire inside code.
 */
import { buildDocIndex, findIncludeCycles, includeEdges, resolveInclude, resolveXref, type DocIndex } from "@core/docsAsCode";
import type { AntoraIndex, AntoraVersionInfo } from "@core/antora";
import { maskCodeRegions, parseFrontmatter } from "@core/metadata";
import { findDuplicateAnchorsInNote } from "@core/duplicateAnchors";
import { adocHeaderAttributeNames } from "@core/adocProperties";
import { isAsciiDocPath } from "@core/parsers/asciidoc";
import type { NoteMetadata } from "@core/types";

export type AuditCategory =
  | "terminology"
  | "broken-link"
  | "broken-xref"
  | "broken-include"
  | "heading-skip"
  | "frontmatter-missing"
  | "structure"
  | "punctuation"
  | "duplicate-anchor";

export type AuditSeverity = "error" | "warning" | "info";

export const AUDIT_CATEGORIES: readonly AuditCategory[] = [
  "terminology", "broken-link", "broken-xref", "broken-include", "heading-skip",
  "frontmatter-missing", "structure", "punctuation", "duplicate-anchor",
];

export const SEVERITY_ORDER: Record<AuditSeverity, number> = { error: 0, warning: 1, info: 2 };

/** Prefix of the issue message emitted for an include cycle. Shared with the
 *  vault health digest so cycle-only counting does not depend on a second copy
 *  of the wording. */
export const INCLUDE_CYCLE_MESSAGE_PREFIX = "include 循环引用：";

/** A glossary entry: seeing any `variants` spelling should suggest `canonical`. */
export interface TermRule {
  canonical: string;
  variants: string[];
}

export interface AuditConfig {
  /** Terminology glossary. Case-insensitive phrase matching. */
  terms: TermRule[];
  /** Frontmatter fields every audited note must carry. */
  requiredFrontmatter: string[];
  /** Issue #379: check required fields against `:attr:` header lines in `.adoc` notes. */
  auditRequiredAttributesForAdoc: boolean;
  /** Maximum allowed increase between adjacent heading levels (1 = no skips). */
  maxHeadingLevelJump: number;
  /** Require exactly one level-1 heading. */
  requireSingleH1: boolean;
  /** Enable halfwidth-punctuation-in-Chinese check. */
  punctuationEnabled: boolean;
  /** Per-category master switch. A category absent from the record defaults ON. */
  rules: Record<AuditCategory, boolean>;
}

/** Every category enabled by default. */
function defaultRules(): Record<AuditCategory, boolean> {
  return Object.fromEntries(AUDIT_CATEGORIES.map((c) => [c, true])) as Record<AuditCategory, boolean>;
}

/**
 * Deliberately conservative defaults: only high-confidence variants (spacing /
 * hyphen drift in English tech terms), `title` as the sole required field, and
 * only comma / semicolon / CJK-to-CJK full stop as warnings. Question/exclamation
 * marks are info because technical prose sometimes uses them halfwidth on purpose.
 */
export const DEFAULT_AUDIT_CONFIG: AuditConfig = {
  terms: [
    { canonical: "frontmatter", variants: ["front matter", "front-matter"] },
    { canonical: "wikilink", variants: ["wiki link", "wiki-link"] },
    { canonical: "live preview", variants: ["live-preview", "livepreview"] },
    { canonical: "backlink", variants: ["back-link", "back link"] },
  ],
  requiredFrontmatter: ["title"],
  auditRequiredAttributesForAdoc: true,
  maxHeadingLevelJump: 1,
  requireSingleH1: true,
  punctuationEnabled: true,
  rules: defaultRules(),
};

/**
 * Merge a partial override over the defaults, filling any missing category
 * switch and keeping array fields whole (a partial can never blank the glossary
 * by omitting it). The single config shared by the audit runner and the AI
 * proofreader is prepared through this helper.
 */
export function mergeAuditConfig(partial?: Partial<AuditConfig>): AuditConfig {
  const base = DEFAULT_AUDIT_CONFIG;
  if (partial === undefined) return { ...base, rules: { ...base.rules } };
  return {
    ...base,
    ...partial,
    terms: Array.isArray(partial.terms) ? partial.terms : base.terms,
    requiredFrontmatter: Array.isArray(partial.requiredFrontmatter)
      ? partial.requiredFrontmatter
      : base.requiredFrontmatter,
    rules: { ...base.rules, ...(partial.rules ?? {}) },
  };
}

export interface AuditIssue {
  path: string;
  category: AuditCategory;
  severity: AuditSeverity;
  /** 1-based, human-facing line / column. */
  line: number;
  column: number;
  /** 0-based char offset in the original content (jump target). */
  from: number;
  message: string;
  /** Trimmed, truncated source line for the results panel. */
  excerpt: string;
}

export interface AuditNoteInput {
  path: string;
  content: string;
  meta: Pick<NoteMetadata, "headings" | "links" | "frontmatter" | "anchors">;
}

export interface AuditEnv {
  /** Same contract as MetadataIndex.resolveLink: null = no such note. */
  resolveLink: (target: string, fromPath: string) => string | null;
  config?: Partial<AuditConfig>;
  /**
   * Every vault path (indexable files). Required for the T-045 xref / include
   * checks: without it they are skipped, so a single-note audit (AI proofread
   * on one note) still works but cannot judge those two categories.
   */
  files?: ReadonlyArray<string>;
  /**
   * Pre-built index for `files`. `auditVault` builds it once; without it every
   * audited note would rebuild the whole vault index just for the xref/include
   * checks (O(n²) on a real vault).
   */
  docIndex?: DocIndex;
  /**
   * Antora component/version index (T-045 slice 2). When present, explicit
   * resource ids are resolved against `antora.yml` descriptors instead of the
   * unique-basename heuristic. Absent = plain AsciiDoc vault, behaviour of
   * slice 1 is unchanged.
   */
  antora?: AntoraIndex;
}

export interface AuditReport {
  issues: AuditIssue[];
  filesScanned: number;
  generatedAt: number;
  byCategory: Record<AuditCategory, number>;
  bySeverity: Record<AuditSeverity, number>;
  /** Detected Antora component versions; filled by the runner (pure engine
   *  never reads descriptors). Drives the audit panel's version picker. */
  antoraVersions?: ReadonlyArray<AntoraVersionInfo>;
}

/**
 * Rule descriptions for T-047 (AI proofreading prompt context) and the UI legend.
 * `criteriaEn` exists so the proofreading prompt can follow the UI language
 * without a second copy of the rule set.
 */
export const AUDIT_RULE_DOCS: ReadonlyArray<{
  category: AuditCategory;
  title: string;
  criteria: string;
  criteriaEn: string;
}> = [
  {
    category: "terminology", title: "术语一致性",
    criteria: "英文技术术语只使用词表中的规范写法；发现变体（空格/连字符漂移）时提示替换为规范词。",
    criteriaEn: "Use only the canonical spelling from the glossary for English technical terms; report spacing/hyphen variants of a canonical term.",
  },
  {
    category: "broken-link", title: "失效链接",
    criteria: "wikilink / AsciiDoc xref 必须指向库中真实存在的笔记；外部链接、纯锚点、include 片段不检查。",
    criteriaEn: "A wikilink or AsciiDoc xref must point at a note that exists in this vault; external links, bare anchors and include fragments are out of scope.",
  },
  {
    category: "broken-xref", title: "失效 xref",
    criteria: "AsciiDoc xref / <<路径>> 必须能按「文件相对」或「库根相对」找到文件；Antora 资源 ID 在无唯一同名文件时按无法判定处理，不臆断。",
    criteriaEn: "An AsciiDoc xref / <<path>> must resolve file-relative or vault-root-relative; an Antora resource id with no unique basename is reported as undecidable rather than guessed.",
  },
  {
    category: "broken-include", title: "失效 include / 循环",
    criteria: "include:: 目标必须存在（文件相对，前导 / 为库根），且包含关系不得形成 A→B→A 的环。",
    criteriaEn: "An include:: target must exist (file-relative; a leading / means vault root), and includes must not form a cycle such as A→B→A.",
  },
  {
    category: "heading-skip", title: "标题层级跳级",
    criteria: "相邻标题的层级增量不得超过 1（例如 H2 直接跳到 H4 应修复）。",
    criteriaEn: "Adjacent headings may not increase by more than one level (H2 straight to H4 must be fixed).",
  },
  {
    category: "frontmatter-missing", title: "必填元数据缺失",
    criteria: "笔记 frontmatter 必须包含配置中列出的必填字段（默认 title）；纯 .adoc 改查文档头 :attr: 属性（如 :title:）。",
    criteriaEn: "A note's frontmatter must carry every required field from the configuration (default: title); pure .adoc notes are checked against :attr: document header attributes (e.g. :title:).",
  },
  {
    category: "structure", title: "章节结构偏差",
    criteria: "文档应恰有一个一级标题，且它应是首个标题。",
    criteriaEn: "The document should have exactly one level-1 heading, and it should be the first heading.",
  },
  {
    category: "punctuation", title: "中文标点混用",
    criteria: "中文语境使用全角标点；中文后紧跟半角逗号/分号、中文之间的半角句点视为混用。",
    criteriaEn: "Chinese prose uses fullwidth punctuation; a halfwidth comma/semicolon after a CJK character, or a halfwidth full stop between CJK characters, counts as mixed punctuation.",
  },
  {
    category: "duplicate-anchor", title: "重复锚点",
    criteria: "同一文件内的锚点 ID（[[id]] / 块 ID / anchor:id[]）不得重复；重复时 xref 只会指向第一处，其余位置在审计中标记为警告。条件块内未确认生效的锚点不计入。",
    criteriaEn: "Anchor ids within one file ([[id]] / block id / anchor:id[]) must be unique; a duplicate makes xref resolve to the first occurrence only, so every later occurrence is flagged as a warning. Anchors inside an unconfirmed conditional block are not counted.",
  },
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Blank frontmatter and code regions, preserving offsets (mirrors parseNote). */
export function maskForScan(content: string): string {
  const fm = parseFrontmatter(content);
  const withoutFm = fm ? " ".repeat(fm.to) + content.slice(fm.to) : content;
  return maskCodeRegions(withoutFm);
}

function lineCol(content: string, from: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  const end = Math.max(0, Math.min(from, content.length));
  for (let i = 0; i < end; i++) {
    if (content[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}

function excerptAt(content: string, from: number): string {
  const start = content.lastIndexOf("\n", Math.max(0, from - 1)) + 1;
  let end = content.indexOf("\n", from);
  if (end < 0) end = content.length;
  return content.slice(start, end).trim().slice(0, 120);
}

function issue(
  path: string,
  content: string,
  from: number,
  category: AuditCategory,
  severity: AuditSeverity,
  message: string,
): AuditIssue {
  const { line, column } = lineCol(content, from);
  return { path, category, severity, line, column, from, message, excerpt: excerptAt(content, from) };
}

/** External schemes and pure in-note anchors are never "broken links". */
function isExternalOrAnchor(target: string): boolean {
  return /^(?:https?:|mailto:|tel:|ftp:|data:)/i.test(target) || target.startsWith("#");
}

/** Run all checks against one note. Pure. */
export function auditNote(note: AuditNoteInput, env: AuditEnv): AuditIssue[] {
  const cfg = mergeAuditConfig(env.config);
  const out: AuditIssue[] = [];
  const { path, content, meta } = note;
  const masked = maskForScan(content);
  const ruleOn = (category: AuditCategory) => cfg.rules[category] !== false;

  // 1. terminology ----------------------------------------------------------
  if (ruleOn("terminology")) {
    for (const term of cfg.terms) {
      for (const variant of term.variants) {
        const re = new RegExp(escapeRegex(variant), "gi");
        for (const m of masked.matchAll(re)) {
          const at = m.index ?? 0;
          // A variant that only differs by case from the canonical word is fine.
          if (m[0].toLowerCase() === term.canonical.toLowerCase()) continue;
          out.push(issue(path, content, at, "terminology", "warning",
            `术语「${m[0]}」不规范，建议改为「${term.canonical}」`));
        }
      }
    }
  }

  // 2. broken links ---------------------------------------------------------
  // wikilink / markdown link only: AsciiDoc xref, link-macro and include have
  // their own resolution rules (T-045) and must not be judged by this one.
  if (ruleOn("broken-link")) {
    for (const link of meta.links) {
      const raw = link.target.trim();
      if (!raw || isExternalOrAnchor(raw)) continue;
      if (link.syntax === "include" || link.syntax === "xref" || link.syntax === "xref-short"
        || link.syntax === "link-macro") continue;
      const target = raw.split("#")[0].trim();
      if (!target) continue;
      if (env.resolveLink(target, path) === null) {
        out.push(issue(path, content, link.from, "broken-link", "error",
          `链接目标「${target}」在库中不存在`));
      }
    }
  }

  // 2b. xref / include (T-045) ---------------------------------------------
  if ((env.files !== undefined || env.docIndex !== undefined)
    && (ruleOn("broken-xref") || ruleOn("broken-include"))) {
    const index: DocIndex = env.docIndex ?? buildDocIndex(env.files ?? []);
    for (const link of meta.links) {
      const syntax = link.syntax;
      if (syntax !== "xref" && syntax !== "xref-short" && syntax !== "link-macro" && syntax !== "include") continue;
      const raw = link.target.trim();
      if (raw === "") continue;
      const isInclude = syntax === "include";
      const category: AuditCategory = isInclude ? "broken-include" : "broken-xref";
      if (!ruleOn(category)) continue;
      const resolution = isInclude
        ? resolveInclude(raw, path, index, env.antora)
        : resolveXref(raw, path, index, env.antora);
      if (resolution.status === "resolved") continue;
      const label = isInclude ? "include" : "xref";
      if (resolution.status === "unresolved") {
        const unit = resolution.reason === "versions" ? "个组件版本" : "个文件";
        out.push(issue(path, content, link.from, category, "warning",
          `${label} 目标「${raw}」匹配到 ${resolution.candidates ?? 0} ${unit}，无法确定`));
      } else {
        out.push(issue(path, content, link.from, category, "error",
          `${label} 目标「${raw}」在库中不存在`));
      }
    }
  }

  // 3. heading level skips --------------------------------------------------
  const headings = meta.headings;
  if (ruleOn("heading-skip")) {
    for (let i = 1; i < headings.length; i++) {
      const jump = headings[i].level - headings[i - 1].level;
      if (jump > cfg.maxHeadingLevelJump) {
        out.push(issue(path, content, headings[i].from, "heading-skip", "error",
          `标题层级从 H${headings[i - 1].level} 跳到 H${headings[i].level}（跳级 ${jump}）`));
      }
    }
  }

  // 4. required frontmatter / adoc header attributes -----------------------
  if (ruleOn("frontmatter-missing")) {
    const adoc = isAsciiDocPath(path);
    if (!adoc || cfg.auditRequiredAttributesForAdoc) {
      // AsciiDoc attribute names are case-insensitive; YAML keys are exact.
      const present = adoc
        ? adocHeaderAttributeNames(content)
        : null;
      // For a hybrid YAML-frontmatter `.adoc` file the header parser yields
      // null (`present === null`), so fall back to the YAML fields parsed from
      // the content itself — `meta.frontmatter` is never set for `.adoc`.
      const fields = adoc && present === null
        ? parseFrontmatter(content)?.fields
        : meta.frontmatter?.fields;
      for (const field of cfg.requiredFrontmatter) {
        const ok = present !== null
          ? present.has(field.toLowerCase())
          : Boolean(fields && Object.hasOwn(fields, field));
        if (!ok) {
          out.push(issue(path, content, 0, "frontmatter-missing", "warning",
            `缺少必填元数据字段「${field}」`));
        }
      }
    }
  }

  // 5. structure ------------------------------------------------------------
  if (ruleOn("structure") && cfg.requireSingleH1) {
    const h1 = headings.filter((h) => h.level === 1);
    if (h1.length === 0) {
      const first = headings[0];
      out.push(issue(path, content, first?.from ?? 0, "structure", "warning",
        first
          ? `缺少一级标题（首个标题为 H${first.level}）`
          : "文档没有任何标题"));
    } else if (h1.length > 1) {
      out.push(issue(path, content, h1[1].from, "structure", "warning",
        `存在 ${h1.length} 个一级标题，应只有一个`));
    }
  }

  // 6. halfwidth punctuation inside Chinese prose ---------------------------
  if (ruleOn("punctuation") && cfg.punctuationEnabled) {
    const punctRules: Array<{ re: RegExp; message: string; severity: AuditSeverity }> = [
      { re: /([\u3400-\u9fff]),/g, message: "中文语境建议使用全角逗号「，」", severity: "warning" },
      { re: /([\u3400-\u9fff]);/g, message: "中文语境建议使用全角分号「；」", severity: "warning" },
      { re: /([\u3400-\u9fff])\.(?=[\u3400-\u9fff])/g, message: "中文语境建议使用全角句号「。」", severity: "warning" },
      { re: /([\u3400-\u9fff])\?/g, message: "中文语境建议使用全角问号「？」", severity: "info" },
      { re: /([\u3400-\u9fff])!/g, message: "中文语境建议使用全角叹号「！」", severity: "info" },
    ];
    for (const rule of punctRules) {
      for (const m of masked.matchAll(rule.re)) {
        const at = (m.index ?? 0) + m[0].length - 1;
        out.push(issue(path, content, at, "punctuation", rule.severity, rule.message));
      }
    }
  }

  // 9. duplicate anchors (#482) ---------------------------------------------
  // A repeated id inside one file makes `xref:file#id[]` resolve to the first
  // occurrence silently; flag every occurrence after the first.
  if (ruleOn("duplicate-anchor")) {
    for (const dup of findDuplicateAnchorsInNote(path, meta.anchors)) {
      for (const occurrence of dup.occurrences.slice(1)) {
        out.push(issue(path, content, occurrence.from, "duplicate-anchor", "warning",
          `重复的锚点 ID「${dup.id}」：首次出现在第 ${dup.firstLine} 行，xref 只会指向第一处`));
      }
    }
  }

  out.sort((a, b) => a.from - b.from || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return out;
}

/** Audit a whole vault. Pure; `notes` are pre-read by the caller. */
export function auditVault(notes: readonly AuditNoteInput[], env: AuditEnv): AuditReport {
  const cfg = mergeAuditConfig(env.config);
  const files = notes.map((n) => n.path);
  const index = buildDocIndex(files);
  const noteEnv: AuditEnv = { ...env, files, docIndex: index, config: cfg };
  const issues: AuditIssue[] = [];
  for (const note of notes) issues.push(...auditNote(note, noteEnv));

  // Include cycles span notes: detect once over the whole graph and report the
  // issue on the edge that closes the loop (the author's editable line).
  const edges = includeEdges(notes.map((n) => ({ path: n.path, links: n.meta.links })), index, env.antora);
  if (cfg.rules["broken-include"] !== false && edges.length > 0) {
    const byPath = new Map(notes.map((n) => [n.path, n]));
    for (const cycle of findIncludeCycles(edges)) {
      const edge = edges.find((e) => e.from === cycle[0] && e.to === cycle[1]);
      const note = byPath.get(cycle[0]);
      if (edge === undefined || note === undefined) continue;
      issues.push(issue(note.path, note.content, edge.at, "broken-include", "error",
        `${INCLUDE_CYCLE_MESSAGE_PREFIX}${[...cycle, cycle[0]].join(" → ")}`));
    }
  }

  issues.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    a.path.localeCompare(b.path) || a.line - b.line);

  const byCategory = Object.fromEntries(AUDIT_CATEGORIES.map((c) => [c, 0])) as Record<AuditCategory, number>;
  const bySeverity = { error: 0, warning: 0, info: 0 } as Record<AuditSeverity, number>;
  for (const it of issues) {
    byCategory[it.category]++;
    bySeverity[it.severity]++;
  }
  return { issues, filesScanned: notes.length, generatedAt: Date.now(), byCategory, bySeverity };
}
