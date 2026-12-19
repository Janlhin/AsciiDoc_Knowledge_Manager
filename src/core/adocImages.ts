/**
 * A6: AsciiDoc image localization for the preview pipeline.
 *
 * Include pre-expansion inlines partials into one source. An image written
 * relative to a partial (`image:logo.png[]` in `partials/intro.adoc`) must
 * resolve against THAT partial's directory, not against the root document —
 * the old behavior treated every relative target as relative to the root,
 * so images nested in partials broke.
 *
 * Two layers:
 *  - source rewrite (`rewriteAdocImageSources`): runs per file during include
 *    expansion, when the file's own vault path is known; relative targets are
 *    normalized to a vault-relative candidate;
 *  - DOM localization (`localizeAdocImages`): after the sanitized HTML lands,
 *    each local `<img src>` is mapped to a real attachment through the caller
 *    supplied resolver, then swapped to a readable URL through the injected
 *    `imageSrc` provider (the editor passes the shared blob-URL cache). No
 *    Tauri `convertFileSrc` is referenced here.
 *
 * Pure apart from the injected resolver / imageSrc; no Tauri or singleton
 * access.
 */

/** External / inert schemes that must never be touched by path resolution. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const IMAGE_BLOCK_RE = /^image::([^\[]*)\[(.*)\]\s*$/;
const IMAGE_INLINE_RE = /image:([^\[\s]*)\[(.*)\]/g;
const RAW_IMG_RE = /(<img\b[^>]*\bsrc=)("|')([^"']*)\2/gi;

/**
 * Normalize an image target against the directory of `fromPath`.
 *
 * Returns the vault-relative candidate path, or null when the target must be
 * left alone: empty / anchor / external scheme / protocol-relative, or a
 * `..` that escapes the vault root. A leading `/` is vault-root-relative.
 */
export function normalizeVaultImageTarget(target: string, fromPath: string): string | null {
  let raw = target.trim();
  if (raw === "" || raw.startsWith("#")) return null;
  if (SCHEME_RE.test(raw) || raw.startsWith("//")) return null;
  // Leave unresolved attribute placeholders (e.g. `{imagesdir}/logo.png`)
  // for the converter's attribute substitution rather than guessing.
  if (raw.includes("{")) return null;

  let segs: string[];
  if (raw.startsWith("/")) {
    segs = [];
    raw = raw.slice(1);
  } else {
    segs = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")).split("/") : [];
  }
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (segs.length === 0) return null;
      segs.pop();
      continue;
    }
    segs.push(seg);
  }
  return segs.join("/");
}

/** Rewrite one image macro target, when it normalizes to a vault-relative path. */
function rewriteMacroTarget(rawTarget: string, fromPath: string): string {
  const normalized = normalizeVaultImageTarget(rawTarget, fromPath);
  return normalized ?? rawTarget;
}

/**
 * Rewrite image targets in one AsciiDoc source that belongs to `fromPath`.
 * Block `image::` macros, inline `image:` macros and raw `<img src>` HTML are
 * covered; external URLs, anchors and attribute placeholders pass through.
 */
export function rewriteAdocImageSources(source: string, fromPath: string): string {
  const lines = source.split("\n");
  let fence: string | null = null;
  const out = lines.map((line) => {
    // Literal examples and comments are source text, not active image macros.
    const delimiter = /^(?:-{4,}|\.{4,}|\/{4,}|\${4})\s*$/.exec(line);
    if (fence !== null) {
      if (line.trimEnd() === fence) fence = null;
      return line;
    }
    if (delimiter) {
      fence = line.trimEnd();
      return line;
    }
    // Indented literal paragraphs retain image syntax as displayed text.
    if (/^\s+\S/.test(line)) return line;
    if (/^\s*\/\//.test(line)) return line;
    const block = IMAGE_BLOCK_RE.exec(line);
    if (block) {
      const [, target, attrs] = block;
      return `image::${rewriteMacroTarget(target, fromPath)}[${attrs}]`;
    }
    const inline = line.replace(IMAGE_INLINE_RE, (_m, target: string, attrs: string) => {
      return `image:${rewriteMacroTarget(target, fromPath)}[${attrs}]`;
    });
    const rawImg = inline.replace(RAW_IMG_RE, (_m, prefix: string, quote: string, src: string) => {
      const normalized = normalizeVaultImageTarget(src, fromPath);
      return `${prefix}${quote}${normalized ?? src}${quote}`;
    });
    return rawImg;
  });
  return out.join("\n");
}

/** Caller-supplied attachment resolution + image URL providers (editor passes the shared cache). */
export interface AdocImageContext {
  /** Resolve a vault-relative candidate to a real attachment path, or null. */
  resolveAttachment(target: string, fromPath: string): string | null;
  /** Readable URL for a vault attachment (blob URL / data URI / …). */
  imageSrc(path: string): Promise<string>;
  /** Vault path of the document the preview belongs to. */
  fromPath: string;
}

/** Is this src an inert / external value the localization must skip? */
function isLocalVaultSrc(src: string): boolean {
  if (src === "" || src.startsWith("#")) return false;
  if (SCHEME_RE.test(src) || src.startsWith("//")) return false;
  return true;
}

/** Percent-decoded form of `src`, or null when it has no escapes / is malformed. */
function decodedSrc(src: string): string | null {
  if (!src.includes("%")) return null;
  try {
    const decoded = decodeURIComponent(src);
    return decoded === src ? null : decoded;
  } catch {
    return null;
  }
}

/**
 * Resolve an emitted `<img src>` to a vault attachment. Asciidoctor
 * percent-encodes spaces in image targets (`my image.png` -> `my%20image.png`)
 * while the vault index holds the real name, so the decoded form is tried
 * after the raw one (raw first: a file literally named `a%20b.png` still wins).
 */
function resolveImageSrc(raw: string, ctx: AdocImageContext): string | null {
  const direct = ctx.resolveAttachment(raw, ctx.fromPath);
  if (direct !== null) return direct;
  const decoded = decodedSrc(raw);
  return decoded === null ? null : ctx.resolveAttachment(decoded, ctx.fromPath);
}

/**
 * Localize every local `<img src>` under `root` to a readable attachment URL.
 * A missing attachment / failed read marks the image `.geode-embed-failed`;
 * never throws for one bad element.
 */
export async function localizeAdocImages(root: HTMLElement, ctx: AdocImageContext): Promise<void> {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>("img[src]"));
  await Promise.all(
    imgs.map(async (img) => {
      const raw = img.getAttribute("src") ?? "";
      if (!isLocalVaultSrc(raw)) return;
      const vaultPath = resolveImageSrc(raw, ctx);
      if (vaultPath === null) {
        img.classList.add("geode-embed-failed");
        return;
      }
      try {
        const url = await ctx.imageSrc(vaultPath);
        img.addEventListener(
          "error",
          () => img.classList.add("geode-embed-failed"),
          { once: true },
        );
        img.src = url;
      } catch {
        img.classList.add("geode-embed-failed");
      }
    }),
  );
}
