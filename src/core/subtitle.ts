/**
 * Unified, read-only subtitle parsing (issues #267 — ASS / SSA / SRT / VTT).
 *
 * Pure and framework-free: the preview component owns the only impure step
 * (reading bytes from the vault); everything here produces plain strings and a
 * whitelisted style subset so the UI can render React text nodes with CSS
 * properties from a strict allow-list. No HTML is ever produced or returned.
 *
 * SRT / VTT normalize into the same cue model; ASS / SSA retain a basic style
 * layer (font, size, primary colour, bold/italic, alignment) and degrade
 * advanced effects (`\move`, `\t`, vector drawing `\p`, `\clip`, `\pos`, …)
 * safely to static styles without throwing.
 */
import { fileExtension } from "./attachments";

export type SubtitleFormat = "ass" | "ssa" | "srt" | "vtt";

/** Caps from issue #267: 10,000 cues / 5 MB per file. */
export const SUBTITLE_MAX_CUES = 10_000;
export const SUBTITLE_MAX_BYTES = 5 * 1024 * 1024;
/** Bound a single pathological cue line before it reaches the DOM. */
const MAX_CUE_TEXT_LENGTH = 4_000;

/** Whitelisted visual attributes; every value is validated before use. */
export interface SubtitleStyle {
  fontName?: string;
  fontSize?: number;
  primaryColor?: string;
  bold?: boolean;
  italic?: boolean;
  /** ASS/SSA numeric alignment, 1..9 (7 = top-left, 5 = center, 2 = bottom-center). */
  alignment?: number;
}

export interface SubtitleCue {
  index: number;
  startMs: number;
  endMs: number;
  /** Plain text; embedded newlines represent dialogue line breaks. */
  text: string;
  style: SubtitleStyle;
}

export interface SubtitleDocument {
  format: SubtitleFormat;
  cues: SubtitleCue[];
  /** True when the cue cap truncated the file. */
  truncated: boolean;
  /** True when ASS/SSA advanced effects were dropped to a static fallback. */
  degradedEffects: boolean;
}

/** Thrown when a subtitle file exceeds the byte cap; the UI shows a hint. */
export class SubtitleTooLargeError extends Error {
  constructor() {
    super(`subtitle exceeds ${SUBTITLE_MAX_BYTES} bytes`);
    this.name = "SubtitleTooLargeError";
  }
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const SAFE_FONT_NAME = /^[A-Za-z0-9 _-]{1,60}$/;
const ASS_COLOR = /^&H?([0-9a-fA-F]{6}|[0-9a-fA-F]{8})&?$/;

/** Reject any non-whitelisted style value so CSS injection is impossible. */
export function sanitizeSubtitleStyle(input: Partial<SubtitleStyle>): SubtitleStyle {
  const out: SubtitleStyle = {};
  if (typeof input.fontName === "string" && SAFE_FONT_NAME.test(input.fontName)) {
    out.fontName = input.fontName;
  }
  if (typeof input.fontSize === "number" && Number.isFinite(input.fontSize)) {
    out.fontSize = Math.min(96, Math.max(8, Math.round(input.fontSize)));
  }
  if (typeof input.primaryColor === "string" && HEX_COLOR.test(input.primaryColor)) {
    out.primaryColor = input.primaryColor;
  }
  if (typeof input.bold === "boolean") out.bold = input.bold;
  if (typeof input.italic === "boolean") out.italic = input.italic;
  if (
    typeof input.alignment === "number" &&
    Number.isInteger(input.alignment) &&
    input.alignment >= 1 &&
    input.alignment <= 9
  ) {
    out.alignment = input.alignment;
  }
  return out;
}

/** Convert an ASS/SSA `&HAABBGGRR` colour to `#RRGGBB` (alpha ignored). */
export function assColorToHex(raw: string): string | undefined {
  const m = ASS_COLOR.exec(raw.trim());
  if (!m) return undefined;
  const hex = m[1].slice(-6);
  const bgr = hex.match(/../g);
  if (!bgr) return undefined;
  const candidate = `#${bgr[2]}${bgr[1]}${bgr[0]}`.toLowerCase();
  return HEX_COLOR.test(candidate) ? candidate : undefined;
}

/** `H:MM:SS.cc` (ASS/SSA, centiseconds) → milliseconds. */
export function parseAssTime(raw: string): number | null {
  const m = /^(\d{1,3}):([0-5]\d):([0-5]\d)\.(\d{1,2})$/.exec(raw.trim());
  if (!m) return null;
  const frac = m[4].length === 1 ? Number(m[4]) * 100 : Number(m[4]);
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + frac * 10;
}

/** `HH:MM:SS,mmm` (SRT) or `HH:MM:SS.mmm` (VTT) → milliseconds. */
export function parseCueTime(raw: string): number | null {
  const m = /^(\d{1,3}):([0-5]\d):([0-5]\d)[,.](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const frac = Number(m[4].padEnd(3, "0"));
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + frac;
}

/** `ms` → `HH:MM:SS.mmm` for the timeline UI. */
export function formatTimestamp(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

/** Strip VTT/SRT inline markup (`<b>`, `<c.yellow>`, `<v Speaker>`, …).
 *  The result is always plain text, never HTML. */
function stripInlineMarkup(raw: string): string {
  return raw
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function buildDocument(
  format: SubtitleFormat,
  rawCues: Omit<SubtitleCue, "index">[],
  degradedEffects: boolean,
): SubtitleDocument {
  const truncated = rawCues.length > SUBTITLE_MAX_CUES;
  const cues = rawCues.slice(0, SUBTITLE_MAX_CUES).map((cue, index) => ({
    ...cue,
    index,
    startMs: Math.min(Math.max(cue.startMs, 0), Math.max(cue.endMs, 0)),
    endMs: Math.max(cue.endMs, 0),
    text: cue.text.slice(0, MAX_CUE_TEXT_LENGTH),
  }));
  return { format, cues, truncated, degradedEffects };
}

const CUE_TIME_LINE =
  /^\s*(\d{1,3}:[0-5]\d:[0-5]\d[,.]\d{1,3})\s*-->\s*(\d{1,3}:[0-5]\d:[0-5]\d[,.]\d{1,3})(?:\s+.*)?$/;

/** Parse SRT or VTT cue blocks into the unified model. */
function parseWebVttOrSrt(text: string, format: "srt" | "vtt"): SubtitleDocument {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const cues: Omit<SubtitleCue, "index">[] = [];
  let skipBlock = format === "vtt";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") {
      // WEBVTT header, NOTE/STYLE/REGION blocks end at the first blank line.
      if (format === "vtt" && skipBlock) skipBlock = false;
      continue;
    }
    if (skipBlock) continue;

    const match = CUE_TIME_LINE.exec(line);
    if (!match) {
      // A WEBVTT header / NOTE / STYLE marker starts a non-cue block.
      if (format === "vtt" && /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(line.trim())) {
        skipBlock = true;
      }
      continue;
    }
    const startMs = parseCueTime(match[1]);
    const endMs = parseCueTime(match[2]);
    if (startMs === null || endMs === null) continue;

    const body: string[] = [];
    while (i + 1 < lines.length && lines[i + 1].trim() !== "") {
      i++;
      // VTT supports inline markup tags; SRT dialogue is plain text (React
      // renders it as a text node, so `<...>` can never become live HTML).
      body.push(format === "vtt" ? stripInlineMarkup(lines[i]) : lines[i]);
    }
    const cueText = body.join("\n").trim();
    if (cueText !== "") {
      cues.push({ startMs, endMs, text: cueText, style: {} });
    }
  }
  return buildDocument(format, cues, false);
}

interface ParsedAssStyle {
  fontname?: string;
  fontsize?: number;
  primarycolour?: string;
  bold?: boolean;
  italic?: boolean;
  alignment?: number;
}

/** Extract style definitions from `[V4+ Styles]` / `[V4 Styles]`. */
function collectAssStyles(lines: string[]): Map<string, ParsedAssStyle> {
  const styles = new Map<string, ParsedAssStyle>();
  let formatKeys: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (/^Format\s*:/i.test(line)) {
      formatKeys = line.slice(line.indexOf(":") + 1).split(",").map((k) => k.trim().toLowerCase());
      continue;
    }
    if (!/^Style\s*:/i.test(line) || formatKeys.length === 0) continue;
    const values = line.slice(line.indexOf(":") + 1).split(",").map((v) => v.trim());
    const fields: Record<string, string> = {};
    formatKeys.forEach((key, idx) => {
      fields[key] = values[idx] ?? "";
    });
    const name = fields["name"];
    if (!name) continue;
    const style: ParsedAssStyle = {
      fontname: fields["fontname"],
      fontsize: Number(fields["fontsize"]),
      primarycolour: fields["primarycolour"],
      bold: fields["bold"] === "-1" || fields["bold"] === "1",
      italic: fields["italic"] === "-1" || fields["italic"] === "1",
      alignment: Number(fields["alignment"]),
    };
    styles.set(name, style);
  }
  return styles;
}

function styleFromAss(style: ParsedAssStyle | undefined): SubtitleStyle {
  if (!style) return {};
  return sanitizeSubtitleStyle({
    fontName: style.fontname,
    fontSize: Number.isFinite(style.fontsize) ? style.fontsize : undefined,
    primaryColor: style.primarycolour ? assColorToHex(style.primarycolour) : undefined,
    bold: style.bold,
    italic: style.italic,
    alignment: style.alignment,
  });
}

interface AssTextResult {
  text: string;
  style: SubtitleStyle;
  degraded: boolean;
}

const ASS_UNSUPPORTED_TAG = /^(\\move|\\t|\\p|\\clip|\\iclip|\\fad|\\fade|\\org|\\fr|\\fax|\\fsc|\\shad|\\bord)/i;

/** Apply a whitelisted subset of ASS override tags; drop complex effects safely. */
function parseAssDialogueText(raw: string, base: SubtitleStyle): AssTextResult {
  let degraded = false;
  const overrides: Partial<SubtitleStyle> = {};
  // Text outside `{...}` is untouched; override blocks never become HTML.
  const text = raw.replace(/\{([^{}]*)\}/g, (_full, block: string) => {
    const tags = block.split("\\");
    let breaks = 0;
    for (const tag of tags) {
      const trimmed = tag.trim();
      if (trimmed === "") continue;
      if (/^[Nn]$/.test(trimmed)) {
        breaks += 1;
        continue;
      }
      if (ASS_UNSUPPORTED_TAG.test(`\\${trimmed}`)) {
        degraded = true;
        continue;
      }
      if (/^pos\s*\(/i.test(trimmed)) {
        degraded = true;
        continue;
      }
      if (/^b\s*-?\d+$/.test(trimmed)) {
        overrides.bold = !/0$/.test(trimmed);
      } else if (/^i\s*-?\d+$/.test(trimmed)) {
        overrides.italic = !/0$/.test(trimmed);
      } else if (/^fs\s*\d+(\.\d+)?$/.test(trimmed)) {
        overrides.fontSize = Number(trimmed.slice(2));
      } else if (/^(1?c)\s*&H[0-9a-fA-F]{6,8}&?$/.test(trimmed)) {
        const m = /&H[0-9a-fA-F]{6,8}&?/.exec(trimmed);
        if (m) {
          const hex = assColorToHex(m[0]);
          if (hex) overrides.primaryColor = hex;
        }
      } else if (/^fn[^\\]+$/.test(trimmed)) {
        overrides.fontName = trimmed.slice(2);
      } else if (/^an\s*[1-9]$/.test(trimmed)) {
        overrides.alignment = Number(trimmed.slice(2));
      } else if (/^[a-z]/i.test(trimmed)) {
        // Unknown tag: degrade silently rather than fail the whole file.
        degraded = true;
      }
    }
    return "\n".repeat(breaks);
  });
  // Bare `\N` / `\n` outside override blocks is also treated as a line break.
  const normalized = text.replace(/\\N/gi, "\n").replace(/\\n/g, "\n").trim();
  return {
    text: normalized,
    style: sanitizeSubtitleStyle({ ...base, ...overrides }),
    degraded,
  };
}

/** Parse ASS / SSA script sections (`[V4+ Styles]` / `[V4 Styles]` + `[Events]`). */
function parseAssOrSsa(text: string, format: "ass" | "ssa"): SubtitleDocument {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let section = "";
  let styleSectionLines: string[] = [];
  let eventFormatKeys: string[] = [];
  let styles = new Map<string, ParsedAssStyle>();
  const cues: Omit<SubtitleCue, "index">[] = [];
  let degraded = false;

  const finishStyles = (): void => {
    styles = collectAssStyles(styleSectionLines);
    styleSectionLines = [];
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      if (section === "v4+ styles" || section === "v4 styles") finishStyles();
      section = line.slice(1, -1).trim().toLowerCase();
      if (section !== "events" && section !== "v4+ styles" && section !== "v4 styles") {
        styleSectionLines = [];
      }
      continue;
    }
    if (section === "v4+ styles" || section === "v4 styles") {
      styleSectionLines.push(line);
    } else if (section === "events") {
      if (/^Format\s*:/i.test(line)) {
        eventFormatKeys = line.slice(line.indexOf(":") + 1).split(",").map((k) => k.trim().toLowerCase());
        continue;
      }
      if (!/^Dialogue\s*:/i.test(line) || eventFormatKeys.length === 0) continue;
      // Text is the last field and may itself contain commas: split only N-1 times.
      const payload = line.slice(line.indexOf(":") + 1);
      const parts: string[] = [];
      let rest = payload;
      for (let i = 0; i < eventFormatKeys.length - 1; i++) {
        const comma = rest.indexOf(",");
        if (comma < 0) break;
        parts.push(rest.slice(0, comma).trim());
        rest = rest.slice(comma + 1);
      }
      parts.push(rest.trim());
      const fields: Record<string, string> = {};
      eventFormatKeys.forEach((key, idx) => {
        fields[key] = parts[idx] ?? "";
      });
      const startMs = parseAssTime(fields["start"] ?? "");
      const endMs = parseAssTime(fields["end"] ?? "");
      if (startMs === null || endMs === null) continue;
      const baseStyle = styleFromAss(styles.get(fields["style"] ?? ""));
      const parsed = parseAssDialogueText(fields["text"] ?? "", baseStyle);
      if (parsed.degraded) degraded = true;
      if (parsed.text !== "") {
        cues.push({ startMs, endMs, text: parsed.text, style: parsed.style });
      }
    }
  }
  if (section === "v4+ styles" || section === "v4 styles") finishStyles();
  return buildDocument(format, cues, degraded);
}

/** Subtitle format for a vault path, or null if not a subtitle extension. */
export function subtitleFormatFromPath(path: string): SubtitleFormat | null {
  const ext = fileExtension(path);
  return ext === "ass" || ext === "ssa" || ext === "srt" || ext === "vtt" ? ext : null;
}

/** Parse a subtitle file into the unified, HTML-free cue model. */
export function parseSubtitle(text: string, format: SubtitleFormat): SubtitleDocument {
  if (format === "srt" || format === "vtt") return parseWebVttOrSrt(text, format);
  return parseAssOrSsa(text, format);
}
