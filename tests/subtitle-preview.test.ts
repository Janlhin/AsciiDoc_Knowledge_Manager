// @vitest-environment jsdom
/**
 * #267 — unified subtitle parsing, whitelisted styles, and HTML-injection
 * safety. Covers SRT / VTT normalization, ASS / SSA style layer and safe
 * degradation of advanced effects, size/cue caps, and registry wiring.
 */
import { describe, expect, it } from "vitest";
import {
  assColorToHex,
  formatTimestamp,
  parseAssTime,
  parseCueTime,
  parseSubtitle,
  sanitizeSubtitleStyle,
  SUBTITLE_MAX_CUES,
  subtitleFormatFromPath,
} from "../src/core/subtitle";
import { isEditableTextPath, isAttachmentPath } from "../src/core/attachments";
import { isIndexable } from "../src/core/parsers/indexable";
import { formatPreviewer } from "../src/features/attachment/formatPreview";

describe("SRT / VTT cue normalization", () => {
  it("parses SRT blocks with commas, indices and multi-line dialogue", () => {
    const doc = parseSubtitle(
      "1\n00:00:01,250 --> 00:00:03,500\nHello\nWorld\n\n2\n00:00:04,000 --> 00:00:05,000\nSecond",
      "srt",
    );
    expect(doc.format).toBe("srt");
    expect(doc.cues).toHaveLength(2);
    expect(doc.cues[0]).toMatchObject({ index: 0, startMs: 1250, endMs: 3500, text: "Hello\nWorld" });
    expect(doc.cues[1].text).toBe("Second");
    expect(formatTimestamp(1250)).toBe("00:00:01.250");
  });

  it("parses VTT headers, NOTE/STYLE blocks and strips inline tags as plain text", () => {
    const vtt = [
      "WEBVTT",
      "",
      "NOTE this is a comment",
      "",
      "STYLE",
      "::cue { color: red; }",
      "",
      "00:00:01.000 --> 00:00:02.500 align:center",
      "<c.yellow>Hello</c> <v Speaker>world</v>",
      "",
      "00:00:03.000 --> 00:00:04.000",
      "safe <img src=x onerror=alert(1)> text",
    ].join("\n");
    const doc = parseSubtitle(vtt, "vtt");
    expect(doc.cues).toHaveLength(2);
    expect(doc.cues[0].text).toBe("Hello world");
    // Tags are removed; nothing is ever parsed as HTML.
    expect(doc.cues[1].text).not.toContain("<img");
    expect(doc.cues[1].text).not.toContain("onerror");
    expect(doc.cues[1].text).toContain("safe");
    expect(parseCueTime("01:02:03.456")).toBe(3_723_456);
  });
});

describe("ASS / SSA style layer and safe degradation", () => {
  const ass = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,24,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    "Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\c&H0000FF&\\fs32\\b1}Red\\NSecond line",
    "Dialogue: 0,0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\move(10,20,300,20)\\t(0,500,\\fs50)\\p1}m 0 0 l 100 100",
  ].join("\n");

  it("keeps the whitelisted style subset and converts hard line breaks", () => {
    const doc = parseSubtitle(ass, "ass");
    expect(doc.format).toBe("ass");
    expect(doc.cues).toHaveLength(2);
    expect(doc.cues[0].startMs).toBe(1000);
    expect(doc.cues[0].endMs).toBe(3500);
    expect(doc.cues[0].text).toBe("Red\nSecond line");
    expect(doc.cues[0].style).toMatchObject({
      fontName: "Arial",
      fontSize: 32,
      primaryColor: "#ff0000",
      bold: true,
      alignment: 2,
    });
    expect(parseAssTime("0:00:01.25")).toBe(1250);
    expect(assColorToHex("&H00BBGGRR")).toBeUndefined();
    expect(assColorToHex("&H000000FF&")).toBe("#ff0000");
  });

  it("parses single-digit centiseconds as tenths of a second (#430)", () => {
    expect(parseAssTime("0:00:01.5")).toBe(1500);
    expect(parseAssTime("0:00:01.9")).toBe(1900);
    expect(parseAssTime("0:00:01.0")).toBe(1000);
    expect(parseAssTime("0:00:01.05")).toBe(1050);
    expect(parseAssTime("1:02:03.5")).toBe(3_723_500);
    expect(parseAssTime("0:00:01.123")).toBeNull();

    const doc = parseSubtitle(
      "[Events]\nFormat: Start, End, Style, Text\nDialogue: 0:00:01.5,0:00:02.9,,Single digit centiseconds",
      "ass",
    );
    expect(doc.cues).toHaveLength(1);
    expect(doc.cues[0].startMs).toBe(1500);
    expect(doc.cues[0].endMs).toBe(2900);
  });

  it("degrades \\move / \\t / vector drawing to static style without throwing", () => {
    const doc = parseSubtitle(ass, "ass");
    expect(doc.degradedEffects).toBe(true);
    expect(doc.cues[1].style.fontSize).toBe(24);
    expect(doc.cues[1].text).toContain("m 0 0 l 100 100");
    expect(doc.cues[1].text).not.toContain("\\move");
  });

  it("supports legacy SSA [V4 Styles] sections", () => {
    const ssa = [
      "[Script Info]",
      "ScriptType: v4.00",
      "[V4 Styles]",
      "Format: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Alignment",
      "Style: Legacy,Times New Roman,20,&H00FF0000,-1,0,7",
      "[Events]",
      "Format: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: Marked=0,0:00:02.00,0:00:04.00,Legacy,,0,0,0,,SSA line",
    ].join("\n");
    const doc = parseSubtitle(ssa, "ssa");
    expect(doc.cues).toHaveLength(1);
    expect(doc.cues[0].text).toBe("SSA line");
    expect(doc.cues[0].style).toMatchObject({
      fontName: "Times New Roman",
      fontSize: 20,
      primaryColor: "#0000ff",
      bold: true,
      alignment: 7,
    });
  });

  it("rejects unsafe style values and never emits markup from tags", () => {
    expect(sanitizeSubtitleStyle({
      primaryColor: "url(javascript:alert(1))",
      fontName: "<script>alert(1)</script>",
      fontSize: 9999,
      alignment: 99,
    })).toEqual({ fontSize: 96 });
    const doc = parseSubtitle(
      "[Events]\nFormat: Start, End, Style, Text\nDialogue: 0:00:01.00,0:00:02.00,,<img src=x onerror=alert(1)>",
      "ass",
    );
    expect(doc.cues[0].text).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("caps and registry boundary", () => {
  it("truncates at the cue cap and reports truncated", () => {
    const lines = Array.from(
      { length: SUBTITLE_MAX_CUES + 5 },
      (_, i) => `${i + 1}\n00:00:01,000 --> 00:00:02,000\nLine ${i}`,
    ).join("\n\n");
    const doc = parseSubtitle(lines, "srt");
    expect(doc.cues).toHaveLength(SUBTITLE_MAX_CUES);
    expect(doc.truncated).toBe(true);
  });

  it("registers all four subtitle formats without changing document indexing", () => {
    for (const ext of ["ass", "ssa", "srt", "vtt"]) {
      expect(subtitleFormatFromPath(`media/film.${ext}`)).toBe(ext);
      expect(formatPreviewer(`media/film.${ext}`)?.label).toBe("Subtitle");
      expect(isEditableTextPath(`media/film.${ext}`)).toBe(true);
      expect(isAttachmentPath(`media/film.${ext}`)).toBe(false);
      expect(isIndexable(`media/film.${ext}`)).toBe(false);
    }
  });
});
