import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import { locale as localeStore, useI18n, type I18nKey } from "@core/i18n";
import { streamChat } from "@core/llm/client";
import { capContext, splitCodeFences } from "@core/llm/sse";
import { parseProofreadReply, type ProofreadIssue, type ProofreadParseResult } from "@core/llm/proofread";
import { applyRequireDiff } from "@core/llm/applySettings";
import {
  applyProofreadIssues,
  previewProofreadIssue,
  type ProofreadApplyReason,
  type ProofreadIssueOutcome,
} from "@core/llm/proofreadApply";
import { startProofread, type ProofreadStart } from "@core/llm/proofreadRunner";
import { consumeLlmTurn, pendingLlmTurn } from "@core/llm/request";
import {
  activeLlmProviderId,
  isProviderUsable,
  llmProviders,
  resolveActiveProvider,
  setActiveLlmProvider,
} from "@core/llm/store";
import type { ChatMessage, LlmProvider } from "@core/llm/types";
import { usesOsCredentialStore } from "@core/llm/secrets";
import { useStore } from "@core/store";
import { findActiveTab } from "@core/workspace";
import { requestSettingsSection } from "@core/settingsNav";
import "./ai.scss";

/** Characters of the active note sent as context. ~3k tokens of CJK/English. */
const MAX_CONTEXT_CHARS = 12_000;
/** Skip context for very large notes (the user has files up to 50 MB). */
const MAX_CONTEXT_SOURCE = 2_000_000;

function basename(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function AssistantBody({ text, streaming }: { text: string; streaming: boolean }) {
  const segments = useMemo(() => splitCodeFences(text), [text]);
  return (
    <div className="ai-msg-body">
      {segments.map((segment, index) =>
        segment.kind === "code" ? (
          <pre className="ai-code" key={index} data-lang={segment.lang}>
            <code>{segment.content}</code>
          </pre>
        ) : (
          <div className="ai-text" key={index}>
            {segment.content}
          </div>
        ),
      )}
      {streaming && text === "" && <div className="ai-text ai-thinking">…</div>}
    </div>
  );
}

/** #478: why a finding cannot be applied → localized explanation. */
const APPLY_BLOCK_KEY: Record<ProofreadApplyReason, I18nKey> = {
  "no-edit": "ai.proofreadBlockedNoEdit",
  "excerpt-mismatch": "ai.proofreadBlockedExcerpt",
  "original-missing": "ai.proofreadBlockedOriginal",
  multiline: "ai.proofreadBlockedMultiline",
  identical: "ai.proofreadBlockedIdentical",
  "content-changed": "ai.proofreadBlockedContentChanged",
  overlap: "ai.proofreadBlockedOverlap",
  "snapshot-failed": "ai.proofreadBlockedSnapshot",
};

function blockText(t: ReturnType<typeof useI18n>, reason: ProofreadApplyReason | undefined): string {
  return t(APPLY_BLOCK_KEY[reason ?? "no-edit"] ?? "ai.proofreadBlockedUnknown");
}

/**
 * T-047: findings from an AI proofreading turn, as a jumpable list.
 *
 * Rendered under the assistant bubble, not instead of it: the prose verdict
 * stays readable, and a reply we could not parse degrades to a notice rather
 * than to an empty panel that pretends the check ran.
 *
 * Issue #478: every finding also offers "preview changes" → a line-level diff
 * (old line vs the replaced line) with "apply this" / "apply all". Applying is
 * gated by `adkm.ai.applyRequireDiff` (default true): only inside that diff
 * confirmation can a finding be applied — no silent whole-document overwrite.
 * The apply itself snapshots the note first and splices exactly `from..to`
 * through the DocumentManager; a failed write rolls back automatically.
 */
function ProofreadBody({ result }: { result: ProofreadParseResult }) {
  const app = useApp();
  const t = useI18n();
  const requireDiff = useStore(applyRequireDiff);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [outcomes, setOutcomes] = useState<Record<number, ProofreadIssueOutcome>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Synchronous guard: two clicks in one frame must not run two applies. */
  const busyRef = useRef(false);

  const jump = (it: ProofreadIssue) => {
    app.workspace.openFile(it.path);
    app.workspace.revealTarget.set({ path: it.path, from: it.from, to: it.from + 1 });
  };

  /** Live note text for the diff preview: open buffer first, then vault cache. */
  const liveContent = (path: string): string | null =>
    app.documents.get(path)?.getText() ?? app.vault.readCached(path) ?? null;

  const applyTargets = async (targets: Array<{ issue: ProofreadIssue; index: number }>) => {
    if (busyRef.current || targets.length === 0) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const res = await applyProofreadIssues(
        { vault: app.vault, documents: app.documents, now: () => Date.now() },
        targets[0].issue.path,
        targets.map((x) => x.issue),
      );
      setOutcomes((prev) => {
        const next = { ...prev };
        res.outcomes.forEach((outcome, i) => {
          const index = targets[i]?.index;
          if (index !== undefined) next[index] = outcome;
        });
        return next;
      });
      const appliedCount = res.outcomes.filter((o) => o.status === "applied").length;
      const rolled = res.outcomes.find((o) => o.status === "rolled-back");
      const rejected = res.outcomes.find((o) => o.status === "rejected");
      if (rolled !== undefined && rolled.status === "rolled-back") {
        setNotice(t("ai.proofreadRolledBack", { error: rolled.error }));
      } else if (appliedCount > 0) {
        setNotice(t("ai.proofreadAppliedNotice", { n: appliedCount }));
      } else if (rejected !== undefined && rejected.status === "rejected") {
        setNotice(blockText(t, rejected.reason));
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const applyOne = (index: number) => {
    const issue = result.issues[index];
    if (issue === undefined) return;
    void applyTargets([{ issue, index }]);
  };

  if (!result.parsed) {
    return (
      <div className="ai-proofread-hint" data-testid="ai-proofread-unstructured">
        {t("ai.proofreadUnstructured")}
      </div>
    );
  }
  if (result.issues.length === 0) {
    return (
      <div className="ai-proofread-hint ai-proofread-ok" data-testid="ai-proofread-clean">
        {t("ai.proofreadClean")}
      </div>
    );
  }
  const dropped = result.rejected + result.outOfRange;
  const remaining = result.issues
    .map((issue, index) => ({ issue, index }))
    .filter(({ issue, index }) => issue.edit !== undefined && outcomes[index]?.status !== "applied");
  const applyAll = () => void applyTargets(remaining);
  return (
    <div className="ai-proofread" data-testid="ai-proofread-result">
      <div className="ai-proofread-head">{t("ai.proofreadIssues", { n: result.issues.length })}</div>
      {dropped > 0 && (
        <div className="ai-proofread-hint" data-testid="ai-proofread-dropped">
          {t("ai.proofreadDropped", { n: dropped })}
        </div>
      )}
      <ul className="ai-proofread-list">
        {result.issues.map((it, index) => {
          const outcome = outcomes[index];
          const applied = outcome?.status === "applied";
          const open = previewIndex === index;
          const preview = open ? previewProofreadIssue(liveContent(it.path), it) : null;
          return (
            <li
              key={`${it.from}:${index}`}
              className={`ai-proofread-item sev-${it.severity}${applied ? " is-applied" : ""}`}
            >
              <div className="ai-proofread-row">
                <button
                  className="ai-proofread-jump"
                  data-testid="ai-proofread-issue"
                  title={t("ai.proofreadJump", { n: it.line })}
                  onClick={() => jump(it)}
                >
                  <span className="ai-proofread-top">
                    <span className={`ai-proofread-dot sev-${it.severity}`} />
                    <span className="ai-proofread-line">:{it.line}</span>
                    <span className="ai-proofread-cat">
                      {it.category === "other"
                        ? t("ai.proofreadCatOther")
                        : t(`docaudit.cat.${it.category}` as Parameters<typeof t>[0])}
                    </span>
                  </span>
                  <span className="ai-proofread-msg">{it.message}</span>
                  {it.suggestion !== undefined && (
                    <span className="ai-proofread-sug">{it.suggestion}</span>
                  )}
                  {it.excerpt !== "" && <span className="ai-proofread-excerpt">{it.excerpt}</span>}
                </button>
                <div className="ai-proofread-actions">
                  {applied && (
                    <span className="ai-proofread-applied" data-testid="ai-proofread-applied">
                      {t("ai.proofreadApplied")}
                    </span>
                  )}
                  <button
                    className="ai-proofread-action"
                    data-testid="ai-proofread-preview"
                    aria-expanded={open}
                    onClick={() => setPreviewIndex((cur) => (cur === index ? null : index))}
                  >
                    {t("ai.proofreadPreview")}
                  </button>
                  {!requireDiff && !applied && (
                    <button
                      className="ai-proofread-action"
                      data-testid="ai-proofread-apply-direct"
                      disabled={busy}
                      onClick={() => applyOne(index)}
                    >
                      {t("ai.proofreadApplyThis")}
                    </button>
                  )}
                </div>
              </div>
              {open && preview !== null && (
                <div
                  className="ai-proofread-diff"
                  data-testid="ai-proofread-diff"
                  role="group"
                  aria-label={t("ai.proofreadDiffTitle", { n: it.line })}
                >
                  <div className="ai-proofread-diff-head">
                    {t("ai.proofreadDiffTitle", { n: it.line })}
                  </div>
                  <div className="ai-proofread-diff-line ai-proofread-diff-old" data-testid="ai-proofread-diff-old">
                    <span className="ai-proofread-diff-tag">{t("ai.proofreadDiffOld")}</span>
                    <code className="ai-proofread-diff-text">{preview.oldLine}</code>
                  </div>
                  {applied ? (
                    <div className="ai-proofread-diff-done" data-testid="ai-proofread-diff-applied">
                      {t("ai.proofreadApplied")}
                    </div>
                  ) : preview.newLine !== null ? (
                    <div className="ai-proofread-diff-line ai-proofread-diff-new" data-testid="ai-proofread-diff-new">
                      <span className="ai-proofread-diff-tag">{t("ai.proofreadDiffNew")}</span>
                      <code className="ai-proofread-diff-text">{preview.newLine}</code>
                    </div>
                  ) : (
                    <div className="ai-proofread-diff-blocked" data-testid="ai-proofread-diff-blocked">
                      {blockText(t, preview.reason)}
                    </div>
                  )}
                  {outcome?.status === "rejected" && (
                    <div className="ai-proofread-diff-blocked" data-testid="ai-proofread-diff-rejected">
                      {blockText(t, outcome.reason)}
                    </div>
                  )}
                  <div className="ai-proofread-diff-actions">
                    {!applied && preview.newLine !== null && (
                      <button
                        className="ai-proofread-apply"
                        data-testid="ai-proofread-apply-one"
                        disabled={busy}
                        onClick={() => applyOne(index)}
                      >
                        {t("ai.proofreadApplyThis")}
                      </button>
                    )}
                    {remaining.length > 0 && (
                      <button
                        className="ai-proofread-apply"
                        data-testid="ai-proofread-apply-all"
                        disabled={busy}
                        onClick={applyAll}
                      >
                        {t("ai.proofreadApplyAll")}
                      </button>
                    )}
                    <button
                      className="ai-proofread-action"
                      data-testid="ai-proofread-close"
                      onClick={() => setPreviewIndex(null)}
                    >
                      {t("ai.proofreadClose")}
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {notice !== null && (
        <div className="ai-proofread-hint ai-proofread-notice" data-testid="ai-proofread-apply-notice" role="status">
          {notice}
        </div>
      )}
    </div>
  );
}

export function AiPanel() {
  const app = useApp();
  const t = useI18n();
  const providers = useStore(llmProviders);
  const activeProviderId = useStore(activeLlmProviderId);
  const provider = resolveActiveProvider(providers, activeProviderId);

  const ws = useStore(app.workspace.state);
  const lastActive = useStore(app.workspace.lastActiveFile);
  const activeTab = findActiveTab(ws);
  const activePath = activeTab?.viewType === "markdown" ? activeTab.filePath : lastActive;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [includeNote, setIncludeNote] = useState(true);
  const [contextTruncated, setContextTruncated] = useState(false);
  const [contextSkipped, setContextSkipped] = useState(false);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  /** Parsed proofreading findings, keyed by assistant message index (T-047). */
  const [proofreads, setProofreads] = useState<Record<number, ProofreadParseResult>>({});
  const [proofreadHint, setProofreadHint] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, streaming]);

  // Stop the in-flight request when the panel unmounts (tab switch / sidebar close).
  useEffect(() => () => abortRef.current?.abort(), []);

  const canSend =
    !streaming && input.trim() !== "" && provider !== null && isProviderUsable(provider);

  const openSettings = () => {
    requestSettingsSection("ai");
    app.workspace.openModal("settings");
  };

  const clear = () => {
    abortRef.current?.abort();
    setMessages([]);
    setError(null);
    setCopiedIndex(null);
    setContextTruncated(false);
    setContextSkipped(false);
    setProofreads({});
    setProofreadHint(null);
  };

  const copy = (index: number, text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedIndex(index);
        window.setTimeout(() => setCopiedIndex((cur) => (cur === index ? null : cur)), 1500);
      })
      .catch(() => {});
  };

  /**
   * The single streaming path. Typed messages and productized turns (T-047
   * proofreading) both end up here, so there is exactly one place that talks to
   * the provider and exactly one place that appends an assistant bubble.
   */
  const runTurn = async (turn: {
    display: string;
    messages: ChatMessage[];
    proofread?: { path: string; content: string; truncated: boolean };
    context?: { truncated: boolean; skipped: boolean };
  }) => {
    if (provider === null || !isProviderUsable(provider)) {
      openSettings();
      return;
    }

    setError(null);
    setContextTruncated(turn.context?.truncated ?? false);
    setContextSkipped(turn.context?.skipped ?? false);
    setProofreadHint(
      turn.proofread !== undefined && turn.proofread.truncated ? t("ai.proofreadTruncated") : null,
    );
    setStreaming(true);

    const history = [...messages, { role: "user" as const, content: turn.display }];
    // The bubble we are about to append; keeps parsed findings attached to it
    // even while later turns grow the list.
    const assistantIndex = history.length;
    const controller = new AbortController();
    abortRef.current = controller;
    setMessages([...history, { role: "assistant", content: "" }]);

    let accumulated = "";
    try {
      await streamChat({
        provider,
        messages: turn.messages,
        signal: controller.signal,
        onDelta: (delta) => {
          accumulated += delta;
          setMessages((prev) => {
            const next = [...prev];
            next[next.length - 1] = { role: "assistant", content: accumulated };
            return next;
          });
        },
      });
      if (turn.proofread !== undefined) {
        const parsed = parseProofreadReply(accumulated, turn.proofread);
        setProofreads((prev) => ({ ...prev, [assistantIndex]: parsed }));
      }
    } catch (e) {
      // A user-initiated "Stop" (or unmount cleanup) aborts the browser fetch
      // with AbortError, while Tauri's cancel path resolves cleanly. Treat an
      // aborted turn as a normal stop, never as a red error banner.
      if (!controller.signal.aborted && !(e instanceof Error && e.name === "AbortError")) {
        setError(e instanceof Error ? e.message : String(e));
      }
      // Remove an empty placeholder so a failed or stopped request leaves no
      // blank bubble; any partial streamed text is kept.
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        return last?.role === "assistant" && last.content === ""
          ? prev.slice(0, -1)
          : prev;
      });
    } finally {
      setStreaming(false);
      abortRef.current = null;
    }
  };

  const send = async () => {
    const text = input.trim();
    if (text === "" || streaming) return;
    if (provider === null || !isProviderUsable(provider)) {
      openSettings();
      return;
    }

    setInput("");

    // Context: cached content first (the open editor usually has it), then a
    // guarded read. Oversized notes are skipped rather than parsed wholesale.
    let noteContext = "";
    let truncated = false;
    let skipped = false;
    if (includeNote && activePath !== null) {
      const length = app.metadata.getMetadata(activePath)?.contentLength ?? 0;
      if (length > MAX_CONTEXT_SOURCE) {
        skipped = true;
      } else {
        const cached = app.vault.readCached(activePath);
        const raw = cached ?? (await app.vault.read(activePath).catch(() => ""));
        const capped = capContext(raw, MAX_CONTEXT_CHARS);
        noteContext = capped.text;
        truncated = capped.truncated;
      }
    }

    const request: ChatMessage[] = [
      { role: "system", content: t("ai.systemPrompt") },
      ...(noteContext !== ""
        ? [{ role: "system" as const, content: `${t("ai.contextHeader")}\n\n${noteContext}` }]
        : []),
      ...messages,
      { role: "user", content: text },
    ];
    void runTurn({ display: text, messages: request, context: { truncated, skipped } });
  };

  /** T-047: compose a convention check for the active note (the runner publishes
   *  the turn; the effect below consumes it through runTurn). */
  const proofread = async () => {
    if (streaming) return;
    const result: ProofreadStart = await startProofread({
      vault: app.vault,
      metadata: app.metadata,
      workspace: app.workspace,
      locale: localeStore.get(),
    });
    if (result.status === "started") return;
    setProofreadHint(
      result.status === "no-note" ? t("ai.proofreadNoNote")
      : result.status === "empty-note" ? t("ai.proofreadEmpty")
      : result.status === "too-large" ? t("ai.proofreadTooLarge")
      : t("ai.proofreadNoProvider"),
    );
  };

  // Consume a published turn exactly once. Works on mount too: a command may
  // open this panel and queue the turn before React ever rendered it.
  const pendingTurn = useStore(pendingLlmTurn);
  useEffect(() => {
    if (pendingTurn === null) return;
    const turn = consumeLlmTurn();
    if (turn === null) return;
    void runTurn({
      display: turn.display,
      messages: turn.messages,
      ...(turn.proofread === undefined ? {} : { proofread: turn.proofread }),
    });
  }, [pendingTurn]);

  const stop = () => {
    abortRef.current?.abort();
  };

  const selectProvider = (next: LlmProvider | undefined) => {
    if (next !== undefined) setActiveLlmProvider(next.id);
  };

  const hasProvider = provider !== null && isProviderUsable(provider);

  return (
    <div className="ai-panel" data-testid="ai-panel">
      <div className="panel-header ai-header">
        <span>{t("ai.title")}</span>
        <div className="ai-header-actions">
          {providers.length > 0 && (
            <select
              className="ai-provider-select"
              data-testid="ai-provider-select"
              aria-label={t("ai.providerAria")}
              value={provider?.id ?? ""}
              onChange={(e) => {
                selectProvider(providers.find((p) => p.id === e.target.value));
              }}
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          )}
          <button
            className="ai-icon-btn"
            data-testid="ai-proofread"
            title={t("ai.proofread")}
            aria-label={t("ai.proofread")}
            disabled={streaming}
            onClick={() => void proofread()}
          >
            <Icon name="check" size={14} />
          </button>
          <button
            className="ai-icon-btn"
            data-testid="ai-open-settings"
            title={t("ai.settings")}
            aria-label={t("ai.settings")}
            onClick={openSettings}
          >
            <Icon name="settings" size={14} />
          </button>
          {messages.length > 0 && (
            <button className="ai-text-btn" onClick={clear} title={t("ai.clear")}>
              {t("ai.clear")}
            </button>
          )}
        </div>
      </div>

      <label className="ai-context-bar" data-testid="ai-context-bar">
        <input
          type="checkbox"
          checked={includeNote && activePath !== null}
          disabled={activePath === null}
          onChange={(e) => setIncludeNote(e.target.checked)}
        />
        <span>{t("ai.includeNote")}</span>
        {activePath !== null ? (
          <span className="ai-context-path" title={activePath}>
            {basename(activePath)}
          </span>
        ) : (
          <span className="ai-context-path">{t("ai.noNote")}</span>
        )}
      </label>
      {(contextTruncated || contextSkipped) && (
        <div className="ai-context-note" data-testid="ai-context-note">
          {contextSkipped ? t("ai.contextSkipped") : t("ai.contextTruncated")}
        </div>
      )}
      {proofreadHint !== null && (
        <div className="ai-context-note" data-testid="ai-proofread-hint">
          {proofreadHint}
        </div>
      )}

      <div className="ai-messages" ref={scrollRef} data-testid="ai-messages">
        {messages.length === 0 ? (
          <div className="ai-empty" data-testid="ai-empty">
            <div className="ai-empty-title">{t("ai.emptyTitle")}</div>
            <div className="ai-empty-body">{t("ai.emptyBody")}</div>
            {!hasProvider && (
              <button className="ai-primary" onClick={openSettings}>
                {t("ai.configure")}
              </button>
            )}
          </div>
        ) : (
          messages.map((message, index) => (
            <div
              key={index}
              className={`ai-msg ai-msg-${message.role}`}
              data-testid={`ai-msg-${message.role}`}
            >
              <div className="ai-msg-role">
                {message.role === "user" ? t("ai.you") : t("ai.assistant")}
                {message.role === "assistant" && message.content !== "" && (
                  <button
                    className="ai-copy-btn"
                    title={t("ai.copy")}
                    onClick={() => copy(index, message.content)}
                  >
                    {copiedIndex === index ? t("ai.copied") : t("ai.copy")}
                  </button>
                )}
              </div>
              {message.role === "user" ? (
                <div className="ai-text">{message.content}</div>
              ) : (
                <>
                  <AssistantBody
                    text={message.content}
                    streaming={streaming && index === messages.length - 1}
                  />
                  {proofreads[index] !== undefined && <ProofreadBody result={proofreads[index]} />}
                </>
              )}
            </div>
          ))
        )}
      </div>

      {error !== null && (
        <div className="ai-error" data-testid="ai-error">
          {t("ai.errorPrefix")}
          {error}
        </div>
      )}

      <div className="ai-composer">
        <textarea
          className="ai-input"
          data-testid="ai-input"
          value={input}
          placeholder={hasProvider ? t("ai.placeholder") : t("ai.noProviderBody")}
          rows={3}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="ai-composer-actions">
          <span className="ai-hint">{t("ai.sendHint")}</span>
          {streaming ? (
            <button className="ai-primary" data-testid="ai-stop" onClick={stop}>
              {t("ai.stop")}
            </button>
          ) : (
            <button
              className="ai-primary"
              data-testid="ai-send"
              disabled={!canSend}
              onClick={() => void send()}
            >
              {t("ai.send")}
            </button>
          )}
        </div>
      </div>

      <div className="ai-footer">
        {usesOsCredentialStore() ? t("ai.privacyOs") : t("ai.privacyBrowser")}
      </div>
    </div>
  );
}
