/**
 * Machine-checkable AGENTS.md clause index (issue #681).
 *
 * `AGENTS.md` indexes normative chapters by title text (not URL anchors). This
 * guard compares the AGENTS.md `## 条款索引` table row-by-row against the fixed
 * in-repo manifest `docs/rule-index.adoc`, so neither side can drift silently.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const AGENTS = `${ROOT}/AGENTS.md`;
const MANIFEST = `${ROOT}/docs/rule-index.adoc`;

interface Row {
  topic: string;
  title: string;
}

function parseAgents(text: string): Row[] {
  const match = /## 条款索引\s*\n([\s\S]*?)\n## /.exec(text);
  if (!match) throw new Error("AGENTS.md: '## 条款索引' section not found");
  return parseTable(match[1], 2);
}

function parseManifest(text: string): Row[] {
  const start = text.indexOf("|===");
  const end = text.indexOf("|===", start + 3);
  if (start < 0 || end < 0) throw new Error("docs/rule-index.adoc: table not found");
  return parseTable(text.slice(start, end), 3);
}

function parseTable(table: string, cols: number): Row[] {
  const rows: Row[] = [];
  for (const line of table.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    if (cells.length < cols) continue;
    if (cells[0] === "主题" || cells[0].startsWith("---")) continue;
    rows.push({ topic: cells[0], title: cells[1].replace(/^§/, "") });
  }
  return rows;
}

export function main(): number {
  const agents = parseAgents(readFileSync(AGENTS, "utf8"));
  const manifest = parseManifest(readFileSync(MANIFEST, "utf8"));
  const errors: string[] = [];
  const max = Math.max(agents.length, manifest.length);
  for (let i = 0; i < max; i++) {
    const a = agents[i];
    const m = manifest[i];
    if (!a || !m) {
      errors.push(`row ${i + 1}: missing in ${!a ? "AGENTS.md" : "docs/rule-index.adoc"}`);
      continue;
    }
    if (a.topic !== m.topic || a.title !== m.title) {
      errors.push(`row ${i + 1}: AGENTS.md [${a.topic} | ${a.title}] != manifest [${m.topic} | ${m.title}]`);
    }
  }
  if (errors.length > 0) {
    console.error(`verify:rule-index: ${errors.length} mismatch(es)`);
    for (const e of errors) console.error(`  ${e}`);
    return 1;
  }
  console.log(`OK: AGENTS.md clause index matches docs/rule-index.adoc (${agents.length} rows)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
