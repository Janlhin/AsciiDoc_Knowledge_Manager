import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { useStore } from "@core/store";
import { useI18n } from "@core/i18n";
import { findActiveTab } from "@core/workspace";
import {
  DIFFERENCE_ROWS,
  SYNTAX_TABS,
  defaultSyntaxTab,
  entriesForTab,
  matchesDifferenceQuery,
  matchesSyntaxQuery,
  type SyntaxTab,
} from "./syntaxGuideData";
import "./syntaxGuide.scss";

const TAB_LABEL_KEY = {
  asciidoc: "syntaxGuide.tabAsciiDoc",
  markdown: "syntaxGuide.tabMarkdown",
  rst: "syntaxGuide.tabRst",
  djot: "syntaxGuide.tabDjot",
  differences: "syntaxGuide.tabDifferences",
} as const;

/**
 * Read-only built-in syntax cheat sheet for AsciiDoc, Markdown, RST and Djot.
 *
 * Default tab follows the active file extension (.adoc → AsciiDoc, .md → Markdown,
 * .rst → RST, .djot → Djot, AsciiDoc-first otherwise); a manual tab choice wins
 * until the detected format changes. Copy uses the Clipboard API with a localized
 * fallback hint — no document write path or CodeMirror transaction is touched.
 */
export function SyntaxGuidePanel() {
  const app = useApp();
  const t = useI18n();
  const ws = useStore(app.workspace.state);
  const lastActive = useStore(app.workspace.lastActiveFile);

  const activeTabFile = findActiveTab(ws);
  const activePath = activeTabFile?.viewType === "markdown" ? activeTabFile.filePath : lastActive;
  const autoTab = defaultSyntaxTab(activePath);

  const [manualTab, setManualTab] = useState<SyntaxTab | null>(null);
  const [query, setQuery] = useState("");
  const [copyNotice, setCopyNotice] = useState<"copied" | "failed" | null>(null);
  const noticeTimer = useRef<number | null>(null);

  // Switching the active file format resets the manual override so the default
  // tab follows the newly opened extension; switching files in the same format
  // keeps the user's manual choice.
  useLayoutEffect(() => {
    setManualTab(null);
  }, [autoTab]);

  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const currentTab: SyntaxTab = manualTab ?? autoTab;
  const selectTab = (tab: SyntaxTab) => {
    setManualTab(tab === autoTab ? null : tab);
    setQuery("");
    setCopyNotice(null);
  };

  const shownEntries = useMemo(
    () => entriesForTab(currentTab).filter((entry) => matchesSyntaxQuery(entry, query, t)),
    [currentTab, query, t],
  );
  const shownDiffRows = useMemo(
    () => DIFFERENCE_ROWS.filter((row) => matchesDifferenceQuery(row, query, t)),
    [query, t],
  );

  const copyExample = async (text: string) => {
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    setCopyNotice(ok ? "copied" : "failed");
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setCopyNotice(null), 2500);
  };

  const isDiff = currentTab === "differences";
  const hasMatches = isDiff ? shownDiffRows.length > 0 : shownEntries.length > 0;

  return (
    <div className="syntax-guide-panel" data-testid="syntax-guide-panel">
      <div className="panel-header">
        <span>{t("syntaxGuide.title")}</span>
      </div>

      <div className="syntax-guide-tabs" role="tablist" aria-label={t("syntaxGuide.title")}>
        {SYNTAX_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={currentTab === tab}
            className={`syntax-guide-tab${currentTab === tab ? " is-active" : ""}`}
            data-testid={`syntax-guide-tab-${tab}`}
            onClick={() => selectTab(tab)}
          >
            {t(TAB_LABEL_KEY[tab])}
          </button>
        ))}
      </div>

      <div className="syntax-guide-format-hint" data-testid="syntax-guide-format-hint">
        {t("syntaxGuide.formatHint")}
      </div>

      <input
        className="syntax-guide-filter"
        data-testid="syntax-guide-filter"
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("syntaxGuide.filterPlaceholder")}
        aria-label={t("syntaxGuide.filterAria")}
      />

      {copyNotice !== null && (
        <div
          className="syntax-guide-notice"
          role="status"
          data-testid="syntax-guide-copy-notice"
        >
          {t(copyNotice === "copied" ? "syntaxGuide.copied" : "syntaxGuide.copyFailed")}
        </div>
      )}

      <div className="syntax-guide-scroll">
        {!hasMatches ? (
          <div className="syntax-guide-empty" data-testid="syntax-guide-empty">
            {t("syntaxGuide.noMatch")}
          </div>
        ) : isDiff ? (
          <>
            <table className="syntax-guide-diff-table" data-testid="syntax-guide-diff-table">
              <thead>
                <tr>
                  <th>{t("syntaxGuide.diffColLeft")}</th>
                  <th>{t("syntaxGuide.diffColRight")}</th>
                  <th>{t("syntaxGuide.diffColNote")}</th>
                </tr>
              </thead>
              <tbody>
                {shownDiffRows.map((row) => (
                  <tr
                    key={row.id}
                    data-testid="syntax-guide-diff-row"
                    data-row-id={row.id}
                  >
                    <td>
                      <strong>{t(row.topicKey)}</strong>
                      <strong className="syntax-guide-diff-format">{t(row.leftLabelKey)}</strong>
                      <pre>{row.leftSyntax}</pre>
                    </td>
                    <td>
                      <strong className="syntax-guide-diff-format">{t(row.rightLabelKey)}</strong>
                      <pre>{row.rightSyntax}</pre>
                    </td>
                    <td>{t(row.noteKey)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="syntax-guide-tristate" data-testid="syntax-guide-tristate">
              {t("syntaxGuide.refTriState")}
            </div>
          </>
        ) : (
          shownEntries.map((entry) => (
            <section
              key={entry.id}
              className="syntax-guide-entry"
              data-testid="syntax-guide-entry"
              data-entry-id={entry.id}
            >
              <div className="syntax-guide-entry-head">
                <h3>{t(entry.titleKey)}</h3>
                <button
                  type="button"
                  className="syntax-guide-copy"
                  data-testid="syntax-guide-copy"
                  title={t("syntaxGuide.copy")}
                  onClick={() => void copyExample(entry.syntax)}
                >
                  <Icon name="copy" size={13} />
                  <span>{t("syntaxGuide.copy")}</span>
                </button>
              </div>
              <p className="syntax-guide-desc">{t(entry.descKey)}</p>
              <pre className="syntax-guide-code">
                <code>{entry.syntax}</code>
              </pre>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
