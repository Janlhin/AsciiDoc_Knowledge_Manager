/**
 * Issue #477: AsciiDoc diagram / math render-tier transforms.
 *
 * Asciidoctor emits `[source,mermaid]` as a highlighted `<pre><code
 * class="language-mermaid">` listing, `[plantuml,svg]` as a plain listing and
 * `[stem]` (latexmath) as a `.stemblock` containing raw `\[…\]` / `\(…\)`.
 * The reading view and export already hydrate `.geode-mermaid[data-mermaid]`
 * and `.geode-math[data-math]` placeholders (core/embeds.ts), so this module
 * rewrites the converted HTML into those same placeholders:
 *
 *  - Mermaid → `.geode-mermaid` (reuses hydrateMermaid; local, offline);
 *  - KaTeX (latexmath only) → `.geode-math.geode-math-block` / `-inline`
 *    (reuses hydrateMath; local, offline);
 *  - PlantUML → `.geode-plantuml` source placeholder. It is NOT rendered
 *    automatically: PlantUML needs Kroki over the network, which the app CSP
 *    forbids for automatic requests. The preview hydration pass adds an
 *    explicit "Render PlantUML" button on demand; export keeps the source.
 *
 * The transform runs AFTER sanitization, on a DOM built from the sanitized
 * fragment; source text is read via `textContent` and written back through
 * DOM APIs, so no raw HTML string ever gets re-injected.
 */

/** Marker role added to `[plantuml…]` block attribute lines before conversion
 *  so the converted `<div class="listingblock geode-plantuml">` is detectable
 *  (Asciidoctor emits no language class for the `plantuml` block style). */
export const PLANTUML_ROLE = "geode-plantuml";

/** Block attribute line that is exactly `[plantuml…]` (optionally indented). */
const PLANTUML_ATTR_LINE_RE = /^(\s*)\[plantuml((?:,[^\]]*)?)\]([ \t]*)$/;

/** Verbatim/open delimiters whose bodies must never be rewritten. */
const VERBATIM_FENCE_RE = /^\s*(-{4,}|\.{4,}|\+{4,}|\/{4,})\s*$/;

/**
 * Annotate `[plantuml…]` block styles with `role="geode-plantuml"` so the
 * converted listing can be recognized. Lines inside verbatim / comment blocks
 * (`----`, `....`, `++++`, `////`) are left byte-identical, and lines that
 * already declare a role are skipped.
 */
export function annotatePlantUmlBlocks(source: string): string {
  const lines = source.split("\n");
  let fenceChar: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const hasCr = raw.endsWith("\r");
    const line = hasCr ? raw.slice(0, -1) : raw;
    const fenceMatch = VERBATIM_FENCE_RE.exec(line);
    if (fenceChar !== null) {
      if (fenceMatch && fenceMatch[1][0] === fenceChar) fenceChar = null;
      continue;
    }
    if (fenceMatch) {
      fenceChar = fenceMatch[1][0];
      continue;
    }
    const attrMatch = PLANTUML_ATTR_LINE_RE.exec(line);
    if (!attrMatch) continue;
    const rest = attrMatch[2];
    if (/(?:^|,)\s*role\s*=/.test(rest)) continue;
    const rewritten = `${attrMatch[1]}[plantuml${rest},role="${PLANTUML_ROLE}"]${attrMatch[3]}`;
    lines[i] = hasCr ? `${rewritten}\r` : rewritten;
  }
  return lines.join("\n");
}

function replaceWithMermaidPlaceholder(doc: Document, pre: HTMLPreElement, source: string): void {
  const wrapper = doc.createElement("div");
  wrapper.className = "geode-mermaid";
  wrapper.setAttribute("data-mermaid", source);
  // Readable fallback until hydration swaps in the SVG (same shape as the
  // Markdown mermaid placeholder so CSS / codeCopy exclusion keep working).
  const sourcePre = doc.createElement("pre");
  sourcePre.className = "geode-mermaid-source";
  const code = doc.createElement("code");
  code.textContent = source;
  sourcePre.appendChild(code);
  wrapper.appendChild(sourcePre);
  pre.replaceWith(wrapper);
}

function replaceWithPlantUmlPlaceholder(
  doc: Document,
  pre: HTMLPreElement,
  source: string,
): void {
  const wrapper = doc.createElement("div");
  wrapper.className = "geode-plantuml";
  wrapper.setAttribute("data-plantuml", source);
  const sourcePre = doc.createElement("pre");
  sourcePre.className = "geode-plantuml-source";
  const code = doc.createElement("code");
  code.textContent = source;
  sourcePre.appendChild(code);
  wrapper.appendChild(sourcePre);
  pre.replaceWith(wrapper);
}

function isLanguageCode(code: Element | null, lang: string): boolean {
  if (!code) return false;
  return code.classList.contains(`language-${lang}`) || code.getAttribute("data-lang") === lang;
}

const INLINE_STEM_RE = /\\\(([^\n]+?)\\\)/g;

/**
 * Rewrite converted AsciiDoc HTML into hydration placeholders. Runs on a
 * detached DOM parse of the sanitized fragment; returns the serialized body.
 */
export function transformAdocRenderBlocks(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;

  // 1. Listing blocks → mermaid / plantuml placeholders.
  for (const pre of Array.from(body.querySelectorAll<HTMLPreElement>("pre"))) {
    // Skip sources already inside a generated placeholder (identified by their
    // data-* carrier, not the class alone: the annotated listingblock also
    // carries the `geode-plantuml` role class before this transform runs).
    if (
      pre.closest(
        ".geode-mermaid[data-mermaid], .geode-plantuml[data-plantuml], .geode-math[data-math]",
      )
    ) {
      continue;
    }
    const code = pre.querySelector("code");
    if (isLanguageCode(code, "mermaid")) {
      const source = (code?.textContent ?? "").trimEnd();
      if (source.trim() !== "") replaceWithMermaidPlaceholder(doc, pre, source);
      continue;
    }
    const plantUml = pre.closest(".listingblock.geode-plantuml") !== null;
    if (plantUml || isLanguageCode(code, "plantuml")) {
      const source = (code?.textContent ?? pre.textContent ?? "").trim();
      if (source !== "") replaceWithPlantUmlPlaceholder(doc, pre, source);
    }
  }

  // 2. [stem] block (latexmath) → `.geode-math.geode-math-block` placeholder.
  for (const block of Array.from(body.querySelectorAll<HTMLElement>("div.stemblock"))) {
    const content = block.querySelector(".content") ?? block;
    const raw = (content.textContent ?? "").trim();
    if (!raw.startsWith("\\[") || !raw.endsWith("\\]") || raw.length < 4) continue;
    const tex = raw.slice(2, -2).trim();
    if (tex === "") continue;
    const placeholder = doc.createElement("div");
    placeholder.className = "geode-math geode-math-block";
    placeholder.setAttribute("data-math", tex);
    placeholder.textContent = tex;
    block.replaceWith(placeholder);
  }

  // 3. inline `\(…\)` (latexmath stem macro) → `.geode-math.geode-math-inline`.
  const textNodes: Text[] = [];
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.data.includes("\\(")) textNodes.push(node);
  }
  for (const node of textNodes) {
    const parent = node.parentElement;
    if (
      !parent ||
      parent.closest("pre, code, .geode-math, .geode-mermaid, .geode-plantuml, .stemblock")
    ) {
      continue;
    }
    const text = node.data;
    INLINE_STEM_RE.lastIndex = 0;
    if (!INLINE_STEM_RE.test(text)) continue;
    const frag = doc.createDocumentFragment();
    let last = 0;
    let match: RegExpExecArray | null;
    INLINE_STEM_RE.lastIndex = 0;
    while ((match = INLINE_STEM_RE.exec(text)) !== null) {
      if (match.index > last) {
        frag.appendChild(doc.createTextNode(text.slice(last, match.index)));
      }
      const tex = match[1].trim();
      if (tex === "") {
        frag.appendChild(doc.createTextNode(match[0]));
      } else {
        const span = doc.createElement("span");
        span.className = "geode-math geode-math-inline";
        span.setAttribute("data-math", tex);
        // Keep the original delimiters readable if KaTeX never hydrates.
        span.textContent = match[0];
        frag.appendChild(span);
      }
      last = match.index + match[0].length;
    }
    if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
    node.replaceWith(frag);
  }

  return body.innerHTML;
}
