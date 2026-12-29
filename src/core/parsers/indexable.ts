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

/** 链接解析时按优先级尝试的扩展名：保持 md/adoc 的既有优先级，再试 rst/djot，最后 txt。
 *  同名无后缀链接仍由 `MetadataIndex.resolveLink` 的「同格式优先」规则先筛选。 */
export const RESOLVE_EXTENSIONS = [".md", ".adoc", ".rst", ".djot", ".txt"] as const;
