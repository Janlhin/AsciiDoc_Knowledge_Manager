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
 *    normalized to a vault-relative candidate, honoring the file's own
 *    `imagesdir` attribute (Asciidoctor joins imagesdir to a relative target
 *    before resolving it against the document base dir);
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
const IMAGE_INLINE_RE = /image:([^\[\s]*)\[([^\]]*)\]/g;
const RAW_IMG_RE = /(<img\b[^>]*\bsrc=)("|')([^"']*)\2/gi;
/** AsciiDoc document attribute declaration: `:imagesdir: images` or `:imagesdir!:`. */
const IMAGESDIR_ATTR_RE = /^\s*:imagesdir(!?):\s*(.*?)\s*$/i;
const VERBATIM_DELIMITER_RE = /^(?:-{4,}|\.{4,}|\/{4,}|\${4})\s*$/;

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

/**
 * Read the document's `imagesdir` attribute from its source. The last
 * declaration wins; an explicit unset (`:imagesdir!:`) or an empty value
 * resets it to null. Placeholder / scheme values are left for the converter's
 * attribute substitution rather than guessed here.
 */
function readImagesdir(source: string): string | null {
  let current: string | null = null;
  for (const line of source.split("\n")) {
    const match = IMAGESDIR_ATTR_RE.exec(line);
    if (!match) continue;
    if (match[1] === "!" || match[2] === "") {
      current = null;
    } else {
      current = match[2];
    }
  }
  return current;
}

/**
 * Join the document's `imagesdir` to a relative target, mirroring Asciidoctor
 * (`imagesdir` + `/` + target). Returns the composed target, or null when the
 * imagesdir must not be applied (root-absolute / external / placeholder
 * target, or an external / placeholder imagesdir).
 */
function composeImagesdir(target: string, imagesdir: string | null): string | null {
  if (!imagesdir || imagesdir === "") return null;
  if (
    target.startsWith("/") ||
    SCHEME_RE.test(target) ||
    target.startsWith("//") ||
    target.includes("{")
  ) {
    return null;
  }
  const dir = imagesdir.replace(/\/+$/, "");
  if (!dir || SCHEME_RE.test(dir) || dir.startsWith("//") || dir.includes("{")) return null;
  return `${dir}/${target}`;
}

/**
 * Resolve an image target against the directory of `fromPath`, honoring the
 * document's `imagesdir`. Returns the vault-relative candidate (without a
 * leading `/`), or null when the target must be left alone (external, anchor,
 * unresolved placeholder).
 */
export function resolveAdocImageTarget(
  rawTarget: string,
  imagesdir: string | null,
  fromPath: string,
): string | null {
  const target = rawTarget.trim();
  if (target === "" || target.startsWith("#")) return null;
  if (SCHEME_RE.test(target) || target.startsWith("//")) return null;
  if (target.includes("{")) return null;
  const composed = composeImagesdir(target, imagesdir);
  return normalizeVaultImageTarget(composed ?? target, fromPath);
}

/**
 * Rewrite one image target (macro or raw `<img src>`) to its vault form.
 * When imagesdir joined the target (or any imagesdir is active), emit a
 * vault-root-absolute path so the converter does not prepend imagesdir a
 * second time (#147, #428); without an imagesdir the existing vault-relative
 * form is kept, except for root-absolute targets which retain their leading `/`
 * so `:imagesdir:` cannot turn `/assets/x.png` into `images/assets/x.png`.
 */
function rewriteTarget(rawTarget: string, imagesdir: string | null, fromPath: string): string {
  const target = rawTarget.trim();
  const normalized = resolveAdocImageTarget(target, imagesdir, fromPath);
  if (normalized === null) return target;
  return imagesdir !== null || target.startsWith("/") ? `/${normalized}` : normalized;
}

/**
 * Rewrite image targets in one AsciiDoc source that belongs to `fromPath`.
 * Block `image::` macros, inline `image:` macros and raw `<img src>` HTML are
 * covered; external URLs, anchors and attribute placeholders pass through.
 */
export function rewriteAdocImageSources(source: string, fromPath: string): string {
  const imagesdir = readImagesdir(source);
  const lines = source.split("\n");
  let fence: string | null = null;
  const out = lines.map((line) => {
    // Literal examples and comments are source text, not active image macros.
    const delimiter = VERBATIM_DELIMITER_RE.exec(line);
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
      return `image::${rewriteTarget(target, imagesdir, fromPath)}[${attrs}]`;
    }
    const inline = line.replace(IMAGE_INLINE_RE, (_m, target: string, attrs: string) => {
      return `image:${rewriteTarget(target, imagesdir, fromPath)}[${attrs}]`;
    });
    const rawImg = inline.replace(RAW_IMG_RE, (_m, prefix: string, quote: string, src: string) => {
      return `${prefix}${quote}${rewriteTarget(src, imagesdir, fromPath)}${quote}`;
    });
    return rawImg;
  });
  return out.join("\n");
}

/**
 * Collect every image target on an active (non-verbatim) line: block `image::`,
 * inline `image:` macros and raw `<img src>` HTML. External URLs, anchors and
 * attribute placeholders pass through unchanged here.
 */
function collectActiveImageTargets(line: string): string[] {
  const targets: string[] = [];
  const block = IMAGE_BLOCK_RE.exec(line);
  if (block && block[1] && block[1].trim() !== "") targets.push(block[1]);
  for (const match of line.matchAll(IMAGE_INLINE_RE)) targets.push(match[1]!);
  for (const match of line.matchAll(RAW_IMG_RE)) targets.push(match[3]!);
  return targets;
}

/**
 * Neutralize `:imagesdir:` declarations in an expanded source whose image
 * targets were already rewritten per file. Asciidoctor would otherwise apply
 * the root document's imagesdir a second time to an included partial's target
 * (#428). Verbatim blocks stay verbatim.
 *
 * The decision is made per line, not on the whole source: a declaration is
 * kept only when an active image target still references the built-in
 * `{imagesdir}` attribute (or the declaration itself defines it), so the
 * converter's substitution still has the attribute it needs; every other
 * declaration has been consumed by the per-file rewrite and is removed.
 */
export function stripConsumedImagesdir(source: string): string {
  const lines = source.split("\n");

  // First pass: find out whether any active target still needs the imagesdir
  // attribute for a later substitution.
  let fence: string | null = null;
  let keepsDeclaration = false;
  for (const line of lines) {
    const delimiter = VERBATIM_DELIMITER_RE.exec(line);
    if (fence !== null) {
      if (line.trimEnd() === fence) fence = null;
      continue;
    }
    if (delimiter) {
      fence = line.trimEnd();
      continue;
    }
    // Indented literals and comments are source text, not active image macros.
    if (/^\s+\S/.test(line) || /^\s*\/\//.test(line)) continue;
    if (collectActiveImageTargets(line).some((t) => /\{imagesdir\}/i.test(t))) {
      keepsDeclaration = true;
    }
  }

  fence = null;
  const out = lines.map((line) => {
    const delimiter = VERBATIM_DELIMITER_RE.exec(line);
    if (fence !== null) {
      if (line.trimEnd() === fence) fence = null;
      return line;
    }
    if (delimiter) {
      fence = line.trimEnd();
      return line;
    }
    if (IMAGESDIR_ATTR_RE.test(line)) {
      const stillReferenced = keepsDeclaration || /\{imagesdir\}/i.test(line);
      return stillReferenced ? line : "";
    }
    return line;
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

/** Drop the vault-root prefix from an emitted src (`/assets/x.png` -> `assets/x.png`). */
function vaultRelative(src: string): string {
  return src.startsWith("/") ? src.slice(1) : src;
}

/** Folder of a vault-relative path (`assets/x.png` -> `assets`; a bare name -> `""`). */
function dirOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

/**
 * Resolve an emitted `<img src>` to a vault attachment. Asciidoctor
 * percent-encodes spaces in image targets (`my image.png` -> `my%20image.png`)
 * while the vault index holds the real name, so the decoded form is tried
 * after the raw one (raw first: a file literally named `a%20b.png` still wins).
 *
 * A positioned candidate (carrying a path segment) that only resolves into a
 * different folder is a basename fuzz onto a same-named sibling: it is
 * rejected rather than showing the wrong image (#147).
 */
function resolveImageSrc(raw: string, ctx: AdocImageContext): string | null {
  const decoded = decodedSrc(raw);
  const candidates = [vaultRelative(raw), ...(decoded === null ? [] : [vaultRelative(decoded)])];
  for (const candidate of candidates) {
    const resolved = ctx.resolveAttachment(candidate, ctx.fromPath);
    if (resolved === null) continue;
    if (candidate.includes("/") && dirOf(candidate).toLowerCase() !== dirOf(resolved).toLowerCase()) {
      continue;
    }
    return resolved;
  }
  return null;
}

/**
 * Inline placeholder shown for an attachment that cannot be resolved or read
 * (#142): a neutral dashed box with a generic image glyph and the alt text, so
 * no native broken-image request fires and the full alt stays visible. Colors
 * are neutral gray; the faded look is applied by the stylesheet.
 */
function failedPlaceholderSrc(alt: string): string {
  const text = encodeURIComponent(alt.trim() || "image");
  return (
    "data:image/svg+xml;utf8," +
    "<svg xmlns='http://www.w3.org/2000/svg' width='160' height='56' viewBox='0 0 160 56'>" +
    "<rect x='1.5' y='1.5' width='157' height='53' rx='6' fill='none' stroke='%23888' stroke-width='1.5' stroke-dasharray='5 4'/>" +
    "<circle cx='28' cy='20' r='5' fill='%23888'/>" +
    "<path d='M14 42 L32 27 L45 37 L55 29 L70 42 Z' fill='%23888'/>" +
    `<text x='82' y='32' font-size='11' fill='%23888' font-family='sans-serif'>${text}</text>` +
    "</svg>"
  );
}

/**
 * Mark an image as failed: shared class + a `data-failed` hook, and swap the
 * broken src for the inline placeholder so the WebView never draws a native
 * broken-image glyph. The alt attribute is untouched.
 */
function markImageFailed(img: HTMLImageElement): void {
  img.classList.add("geode-embed-failed");
  img.setAttribute("data-failed", "");
  img.setAttribute("src", failedPlaceholderSrc(img.getAttribute("alt") ?? ""));
}

/**
 * Localize every local `<img src>` under `root` to a readable attachment URL.
 * A missing attachment / failed read marks the image `.geode-embed-failed` and
 * degrades it to the inline placeholder; never throws for one bad element.
 */
export async function localizeAdocImages(root: HTMLElement, ctx: AdocImageContext): Promise<void> {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>("img[src]"));
  await Promise.all(
    imgs.map(async (img) => {
      const raw = img.getAttribute("src") ?? "";
      if (!isLocalVaultSrc(raw)) return;
      const vaultPath = resolveImageSrc(raw, ctx);
      if (vaultPath === null) {
        markImageFailed(img);
        return;
      }
      try {
        const url = await ctx.imageSrc(vaultPath);
        img.addEventListener("error", () => markImageFailed(img), { once: true });
        img.src = url;
      } catch {
        markImageFailed(img);
      }
    }),
  );
}
