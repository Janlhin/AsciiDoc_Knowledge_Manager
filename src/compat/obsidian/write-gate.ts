/**
 * Issue #74 / docs/format-contract.adoc §6: the Obsidian compatibility shim
 * must not let a plugin turn a Markdown transform into corrupted AsciiDoc (or
 * vice versa). This is an API-level contract gate, NOT a security sandbox:
 * plugins are unsandboxed local code and can always reach non-shim APIs.
 *
 * The gate lives in compat/, never in core/Vault, so host features keep their
 * existing write behaviour. Every plugin-facing write in ./vault.ts funnels
 * through the assertions below.
 */
import type { Vault as GeodeVault } from "@core/vault";
import { extensionOf } from "@core/parsers/indexable";

const NOTE_EXTENSIONS = new Set(["md", "adoc", "txt"]);

/** Thrown for every rejected write; the message is the user-visible reason. */
export class FormatContractViolation extends Error {
  readonly path: string;
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(`ADKM format contract: ${reason} (${path})`);
    this.name = "FormatContractViolation";
    this.path = path;
    this.reason = reason;
  }
}

function reject(path: string, reason: string): never {
  const err = new FormatContractViolation(path, reason);
  console.warn(`[obsidian-compat] write blocked: ${err.message}`);
  throw err;
}

/** Blank code/verbatim regions so prose examples never trip the gate. */
function maskCode(content: string): string {
  let fence: string | null = null;
  return content
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (fence !== null) {
        if (trimmed.startsWith(fence)) fence = null;
        return " ".repeat(line.length);
      }
      const mdFence = /^(`{3,}|~{3,})/.exec(trimmed);
      if (mdFence) {
        fence = mdFence[1][0];
        return " ".repeat(line.length);
      }
      if (/^-{4,}$/.test(trimmed)) {
        fence = "----";
        return " ".repeat(line.length);
      }
      return line.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
    })
    .join("\n");
}

/**
 * Normalized structural tokens of an AsciiDoc source. Comparing the token
 * SETS before/after a plugin write is conservative: changing a target (even
 * to "fix" it) is treated as dropping a construct and rejected.
 */
export function adocTokens(content: string): string[] {
  const text = maskCode(content);
  const out: string[] = [];
  for (const m of text.matchAll(/\bxref:([^\[\s]+)\[/g)) out.push(`xref:${m[1]}`);
  for (const m of text.matchAll(/<<([^<>\n]+)>>/g)) {
    const target = m[1].split(",")[0].trim();
    if (/[\/\\]|\.(?:adoc|md|html?)$/i.test(target.split("#")[0])) out.push(`xref:${target}`);
  }
  for (const m of text.matchAll(/^include::([^\[]+)\[/gm)) out.push(`include:${m[1].trim()}`);
  for (const m of text.matchAll(/^:([A-Za-z0-9_-]+):\s*(.*)$/gm)) {
    out.push(`attr:${m[1].toLowerCase()}=${m[2].trim()}`);
  }
  for (const m of text.matchAll(/^(ifdef|ifndef|endif)::([^\s\[]+)/gm)) {
    out.push(`cond:${m[1]}::${m[2]}`);
  }
  for (const m of text.matchAll(/(?<!x)link:([^\[\s]+)\[/g)) out.push(`link:${m[1]}`);
  return out;
}

/** Markdown-only syntax that an AsciiDoc file would silently mis-render. */
function hasMarkdownOnlySyntax(content: string): boolean {
  const text = maskCode(content);
  return (
    /\[\[[^\]\n]*(?:[#|]|\.(?:md|adoc|txt))[^\]\n]*\]\]/.test(text) ||
    /\[[^\]\n]*\]\((?!https?:|mailto:|data:|ftp:|file:|javascript:)[^)\s]+\)/.test(text)
  );
}

/**
 * Gate one text write. `old` is the existing content (undefined when the file
 * is new); `existed` distinguishes "new file" from "could not verify an
 * existing .adoc" — the latter is rejected rather than guessed.
 */
export function assertTextWriteAllowed(
  path: string,
  next: string,
  old?: string,
  existed = false,
): void {
  const ext = extensionOf(path);
  if (ext === "md") {
    const constructs = [...new Set(adocTokens(next).map((t) => t.split(":")[0]))];
    if (constructs.length > 0) {
      reject(path, `AsciiDoc constructs (${constructs.join(", ")}) cannot be written into .md`);
    }
    return;
  }
  if (ext === "adoc") {
    if (hasMarkdownOnlySyntax(next)) {
      reject(path, "Markdown-only links were written into .adoc");
    }
    if (existed && old === undefined) {
      reject(path, "existing .adoc content could not be verified before writing");
    }
    if (old !== undefined) {
      const before = new Set(adocTokens(old));
      const after = new Set(adocTokens(next));
      const lost = [...before].filter((t) => !after.has(t));
      if (lost.length > 0) {
        reject(path, `write would drop AsciiDoc constructs: ${lost.slice(0, 3).join(", ")}`);
      }
    }
    return;
  }
  // .txt and non-note files (attachments, configs) are outside the format contract.
}

/** Cross-format rename of an indexed note is an implicit conversion: reject. */
export function assertRenameAllowed(oldPath: string, newPath: string): void {
  const from = extensionOf(oldPath);
  const to = extensionOf(newPath);
  if (from !== to && NOTE_EXTENSIONS.has(from) && NOTE_EXTENSIONS.has(to)) {
    reject(newPath, `cross-format rename ${from} → ${to} requires an explicit migration`);
  }
}

/** Plugins must not delete AsciiDoc sources (they may be include/xref targets). */
export function assertDeleteAllowed(path: string): void {
  if (extensionOf(path) === "adoc") {
    reject(path, "plugin deletion of .adoc sources is not allowed; use the host file explorer");
  }
}

/** Binary writes would truncate a note; only non-note targets are allowed. */
export function assertBinaryWriteAllowed(path: string): void {
  const ext = extensionOf(path);
  if (NOTE_EXTENSIONS.has(ext)) {
    reject(path, `binary write to note file .${ext} is not allowed`);
  }
}

type OldTextSource = Pick<GeodeVault, "readCached" | "fileExists" | "read">;

/** Best-effort old-content read for the write gate; undefined means unavailable. */
export async function readOldText(
  vault: OldTextSource,
  path: string,
): Promise<{ existed: boolean; content?: string }> {
  const cache = vault.readCached(path);
  if (cache !== undefined) return { existed: true, content: cache };
  const existed = vault.fileExists(path);
  if (!existed) return { existed: false };
  try {
    return { existed: true, content: await vault.read(path) };
  } catch {
    return { existed: true };
  }
}
