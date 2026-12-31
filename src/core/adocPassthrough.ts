/**
 * A11: restricted-preview passthrough neutralizer.
 *
 * Asciidoctor passes raw HTML through three ways: the `++++` delimited block,
 * the inline `pass:[...]` macro, and inline `+++...+++` passthrough. In
 * restricted mode these are neutralized BEFORE the source reaches the
 * converter, so the preview cannot reach the post-render sanitizer with an
 * active script/style payload.
 *
 * This is a pure line state machine (not one big regex): verbatim fences
 * (`----`, `....`, `$$$$`), block comments and line comments are skipped so a
 * `++++` or `pass:` typed inside a code/example block is left alone. A math
 * block preceded by `[stem]` / `[latexmath]` / `[asciimath]` is also skipped,
 * so formulas keep rendering.
 *
 * Only the render-pipeline copy is transformed. The vault file and editor
 * buffer are never modified; callers opt in via the preview options.
 */

/** Verbatim fence opener/closer, mirroring the adoc language scanner. */
const VERBATIM_RE = /^(-{4,}|\.{4,}|\+{4,}|\${4})\s*$/;
/** Block comment fence: a line that is exactly `////` (plus trailing spaces). */
const BLOCK_COMMENT_RE = /^\/\/\/\/\s*$/;
/** Math block attribute line directly above a fence: `[stem]`, `[latexmath]`, … */
const MATH_ATTR_RE = /^\[\s*(?:stem|latexmath|asciimath)\b/;

type State = "normal" | "code" | "comment";

/**
 * Neutralize raw-HTML passthrough in one AsciiDoc source string.
 *
 * Returns the transformed source; the input string itself is never mutated.
 * Inside verbatim/comment regions content is copied verbatim; outside them:
 *  - a `++++` passthrough block becomes a four-dot literal block, so its HTML
 *    shows as plain text instead of rendering;
 *  - inline `pass:[...]` (including substitution-list variants such as
 *    `pass:q[...]` / `pass:a,q[...]`) and `+++...+++` introducers are
 *    backslash-escaped so the macro/passthrough no longer activates.
 */
export function restrictAdocPassthrough(source: string): string {
  if (source === "") return source;
  const lines = source.split("\n");
  const out: string[] = [];
  let state: State = "normal";
  let fence = "";
  /** True when the previous non-empty line is a math block attribute line. */
  let prevMathAttr = false;

  for (const line of lines) {
    // Inside a block comment: copy until the closing `////` fence.
    if (state === "comment") {
      out.push(line);
      if (BLOCK_COMMENT_RE.test(line)) state = "normal";
      continue;
    }

    // Inside a verbatim block: copy until the matching fence.
    if (state === "code") {
      // The converted former passthrough block closes at the original `++++`;
      // that line is replaced by the four-dot closer rather than copied over.
      if (fence === "literal" && line.trim() === "++++") {
        out.push("....");
        state = "normal";
        fence = "";
        continue;
      }
      out.push(line);
      const f = VERBATIM_RE.exec(line);
      if (f && f[1] === fence) {
        state = "normal";
        fence = "";
      }
      continue;
    }

    if (BLOCK_COMMENT_RE.test(line)) {
      out.push(line);
      state = "comment";
      continue;
    }

    const fenceMatch = VERBATIM_RE.exec(line);
    if (fenceMatch) {
      // A math delimited block keeps its original fence untouched.
      if (prevMathAttr) {
        out.push(line);
        state = "code";
        fence = fenceMatch[1];
        prevMathAttr = false;
        continue;
      }
      // Four-plus passthrough block → four-dot literal block.
      if (fenceMatch[1] === "++++") {
        out.push("....");
        state = "code";
        fence = "literal";
        continue;
      }
      out.push(line);
      state = "code";
      fence = fenceMatch[1];
      continue;
    }

    if (MATH_ATTR_RE.test(line)) {
      prevMathAttr = true;
      out.push(line);
      continue;
    }
    prevMathAttr = false;

    // `//` at column 0 is a line comment: copy, no macro escape.
    if (line.startsWith("//")) {
      out.push(line);
      continue;
    }

    // Inline `pass:[...]` macro (and all `pass:<subs>[...]` variants): escape
    // the first colon so it renders as plain text. Mirrors Asciidoctor's
    // InlinePassMacroRx subs grammar (`pass:([a-z]+(?:,[a-z-]+)*)?\[`).
    let next = line.replace(/pass:([a-z]+(?:,[a-z-]+)*)?\[/g, "pass\\:$1[");
    // Inline three-plus passthrough: escape every plus run.
    next = next.replace(/\+\+\+/g, "\\+\\+\\+");
    out.push(next);
  }

  return out.join("\n");
}
