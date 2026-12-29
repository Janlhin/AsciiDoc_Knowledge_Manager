/**
 * ADKM: 哪些文件算「文档」，参与索引。
 *
 * 放在独立模块里而不是 `metadata.ts`，是因为 `vault.ts` 也要用它过滤文件列表，
 * 而 `vault.ts` 不能反过来依赖 `metadata.ts`（会成环）。
 */

/** Document formats known to ADKM. `.adoc` remains the mandatory out-of-the-box
 *  default; `.rst` / `.djot` are opt-in optional formats (issue #266). */
export type DocFormat = "adoc" | "md" | "rst" | "djot" | "txt";

const INDEXABLE_EXTENSIONS = new Set(["md", "adoc", "txt", "rst", "djot"]);

/** Format dispatch table — never fall through to "non-adoc ⇒ Markdown". */
export function formatOfPath(path: string): DocFormat {
  const ext = extensionOf(path);
  if (ext === "adoc") return "adoc";
  if (ext === "rst") return "rst";
  if (ext === "djot") return "djot";
  if (ext === "txt") return "txt";
  return "md";
}

/** 路径的扩展名（不含点），统一小写；无扩展名返回空串 */
export function extensionOf(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dot = path.lastIndexOf(".");
  return dot > slash ? path.slice(dot + 1).toLowerCase() : "";
}

/** 该路径是否参与索引 */
export function isIndexable(path: string): boolean {
  return INDEXABLE_EXTENSIONS.has(extensionOf(path));
}

/**
 * 去掉可索引文档的扩展名，得到链接解析用的名字。
 * `Notes/Welcome.md` → `Notes/Welcome`；`a/b.adoc` → `a/b`；其它后缀原样返回。
 */
export function stripDocExtension(path: string): string {
  return isIndexable(path) ? path.slice(0, path.lastIndexOf(".")) : path;
}

/** Extension probe order for extension-less links: AsciiDoc first, then the
 *  other optional formats, then Markdown and plain text. The referrer's own
 *  format is probed before this list by `resolveExtensionOrder`. */
export const RESOLVE_EXTENSIONS = [".adoc", ".rst", ".djot", ".md", ".txt"] as const;

/** Extension probe order for an extension-less link written in `fromPath`. */
export function resolveExtensionOrder(fromPath: string): readonly string[] {
  const ext = extensionOf(fromPath);
  const own = isIndexable(fromPath) ? `.${ext}` : "";
  return own ? [own, ...RESOLVE_EXTENSIONS.filter((item) => item !== own)] : RESOLVE_EXTENSIONS;
}

/** Preference rank of a candidate path (lower wins): referrer format →
 *  `.adoc` → `.rst`/`.djot` → `.md` → `.txt`. */
export function formatPreferenceRank(path: string, fromPath: string): number {
  const order = resolveExtensionOrder(fromPath);
  const idx = order.indexOf(`.${extensionOf(path)}`);
  return idx === -1 ? order.length : idx;
}
