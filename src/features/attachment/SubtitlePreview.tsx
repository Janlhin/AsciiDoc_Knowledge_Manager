import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useApp } from "@app/AppContext";
import { useI18n } from "@core/i18n";
import { fileExtension } from "@core/attachments";
import {
  formatTimestamp,
  parseSubtitle,
  SUBTITLE_MAX_BYTES,
  SubtitleTooLargeError,
  type SubtitleDocument,
  type SubtitleStyle,
} from "@core/subtitle";
import { useFormatResource } from "./useFormatResource";

/**
 * ASS / SSA / SRT / VTT subtitle preview (issue #267) — READ-ONLY.
 *
 * Bytes → UTF-8 text → unified cue model in `src/core/subtitle.ts`. Cue dialogue
 * is rendered exclusively through React text nodes, and style attributes pass
 * through a strict whitelist, so hostile markup in a subtitle can never become
 * live HTML. ASS/SSA advanced effects degrade to static styles without errors.
 *
 * A windowed list renders at most a small slice of cues at a time so a
 * 10,000-cue movie subtitle cannot freeze the main thread. Cancellation and
 * disposal follow `useFormatResource`.
 */
const ROW_HEIGHT = 76;
const OVERSCAN = 8;
const VIEWPORT_FALLBACK = 600;
const EMPTY_DOC: SubtitleDocument = { format: "srt", cues: [], truncated: false, degradedEffects: false };

function alignmentToTextAlign(alignment: number | undefined): CSSProperties["textAlign"] {
  if (alignment === undefined) return "center";
  const column = (alignment - 1) % 3;
  return column === 0 ? "left" : column === 2 ? "right" : "center";
}

function styleToCss(style: SubtitleStyle): CSSProperties {
  return {
    fontFamily: style.fontName ?? undefined,
    fontSize: style.fontSize !== undefined ? `${style.fontSize}px` : undefined,
    color: style.primaryColor ?? undefined,
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? "italic" : undefined,
    textAlign: alignmentToTextAlign(style.alignment),
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  };
}

export function SubtitlePreview({ path }: { path: string }) {
  const app = useApp();
  const t = useI18n();
  const [selected, setSelected] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(VIEWPORT_FALLBACK);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSelected(0);
    setScrollTop(0);
  }, [path]);

  const { data, failed } = useFormatResource<SubtitleDocument>(path, async (isCancelled) => {
    const bytes = await app.vault.readBinary(path);
    if (isCancelled()) return { data: EMPTY_DOC };
    if (bytes.byteLength > SUBTITLE_MAX_BYTES) throw new SubtitleTooLargeError();
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (isCancelled()) return { data: EMPTY_DOC };
    const ext = fileExtension(path);
    const format = ext === "ass" || ext === "ssa" || ext === "vtt" ? ext : "srt";
    return { data: parseSubtitle(text, format) };
  });

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const sync = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [data]);

  if (failed) {
    return (
      <div className="attachment-placeholder" data-testid="format-error">
        <span>{t("attachment.loadFailed")}</span>
      </div>
    );
  }
  if (data === null) {
    return (
      <div className="attachment-placeholder" data-testid="subtitle-loading">
        <span>{t("attachment.rendering")}</span>
      </div>
    );
  }
  if (data.cues.length === 0) {
    return (
      <div className="attachment-placeholder" data-testid="subtitle-empty">
        <span>{t("attachment.subtitleEmpty")}</span>
      </div>
    );
  }

  const cue = data.cues[Math.min(selected, data.cues.length - 1)];
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visible = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const end = Math.min(data.cues.length, start + visible);
  const slice = data.cues.slice(start, end);

  return (
    <div className="format-subtitle" data-testid="subtitle-preview" data-subtitle-format={data.format}>
      <div className="format-subtitle-toolbar">
        <span className="format-subtitle-count" data-testid="subtitle-count">
          {t("attachment.subtitleCues", { count: data.cues.length })}
        </span>
        <span className="format-subtitle-time">{formatTimestamp(cue.startMs)} → {formatTimestamp(cue.endMs)}</span>
        {data.degradedEffects && (
          <span className="format-subtitle-notice" data-testid="subtitle-degraded">
            {t("attachment.subtitleDegraded")}
          </span>
        )}
        {data.truncated && (
          <span className="format-subtitle-notice" data-testid="subtitle-truncated">
            {t("attachment.subtitleTruncated", { count: data.cues.length })}
          </span>
        )}
      </div>
      <div className="format-subtitle-stage" data-testid="subtitle-stage">
        <div className="format-subtitle-stage-text" style={styleToCss(cue.style)}>
          {cue.text}
        </div>
      </div>
      <div
        className="format-subtitle-list"
        data-testid="subtitle-list"
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        ref={listRef}
      >
        <div style={{ height: data.cues.length * ROW_HEIGHT, position: "relative" }}>
          {slice.map((item, offset) => {
            const index = start + offset;
            return (
              <button
                type="button"
                key={item.index}
                className={"format-subtitle-cue" + (index === selected ? " is-selected" : "")}
                data-testid="subtitle-cue"
                data-cue-index={item.index}
                style={{ position: "absolute", top: index * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 0 }}
                onClick={() => setSelected(index)}
              >
                <span className="format-subtitle-cue-time">
                  {item.index + 1} · {formatTimestamp(item.startMs)}
                </span>
                <span className="format-subtitle-cue-text" style={styleToCss(item.style)}>
                  {item.text}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
