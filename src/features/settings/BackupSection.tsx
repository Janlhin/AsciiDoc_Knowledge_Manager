/**
 * T-064 / PR #122 / PR #137 — Settings → Backup.
 *
 * Three independent channels live here:
 *   1. the off-disk ZIP backup (`runBackup` + `backupSettings`, unchanged
 *      semantics), now with a scheduler, AES-GCM encrypted archives, a
 *      change-detection manifest and restore-to-directory (#137);
 *   2. the remote-repository backup: one card per remote (GitHub / GitLab /
 *      Hugging Face dataset), any subset enabled, git push of a snapshot (#122).
 *
 * All copy goes through the i18n dictionaries; all failures are reported per
 * remote, with a reason code the dictionary turns into a readable sentence.
 */
import { useEffect, useMemo, useState } from "react";
import { useApp } from "@app/AppContext";
import { Icon } from "@app/icons";
import {
  backupIncremental,
  backupSettings,
  backupVerifyZip,
  checkBackupDir,
  classifyRestoreEntries,
  diffText,
  openRestoreArchive,
  pickBackupDir,
  readArchiveManifest,
  replayChain,
  resolveBackupDir,
  resolveChainReplay,
  RESTORE_COMPARE_MAX_BYTES,
  restoreEntries,
  restorePickDir,
  restoreSelectedEntries,
  runBackup,
  runEncryptedBackup,
  saveBackupIncremental,
  saveBackupSettings,
  setBackupIncremental,
  setBackupVerifyZip,
  tauriBackupIO,
  tauriRestoreIO,
  type BackupDirGrant,
  type OpenedChainMember,
  type DiffLine,
  type RestoreArchive,
  type RestoreEntry,
} from "@core/backup";
import { evaluateSchedule, type BackupSchedule } from "@core/backup/backupSchedule";
import { generateRecoveryCode } from "@core/backup/backupCrypto";
import { confirmAction } from "@core/confirm";
import {
  checkRemote,
  gitBackupSettings,
  parseRemoteUrl,
  remoteSecretName,
  REMOTE_KINDS,
  runAllEnabled,
  runRemoteBackup,
  saveGitBackupSettings,
  updateRemote,
  type BackupStage,
  type GitProbe,
  type RemoteCheckResult,
  type RemoteKind,
  type RemoteRunResult,
  type RemoteSettings,
} from "@core/backup/gitBackup";
import { tauriGitRunner, tauriRepoApi } from "@core/backup/gitBackupTauri";
import { useI18n, type I18nKey } from "@core/i18n";
import { secretDelete, secretGet, secretSet } from "@core/llm/secrets";
import { clearBackupRunAll, peekBackupRunAll } from "@core/settingsNav";
import { useStore } from "@core/store";
import { isTauri } from "@core/vault";
import "./backup.scss";

type Tone = "ok" | "warn" | "err";

interface Note {
  tone: Tone;
  text: string;
}

/** Credential read outcome: "denied" (unlock prompt declined) is distinct from
 *  "missing" (no token stored), so a declined unlock never clears `hasToken`. */
type TokenRead =
  | { status: "ok"; token: string }
  | { status: "missing" }
  | { status: "denied"; error: string };

interface CardRuntime {
  busy: boolean;
  stage: BackupStage | null;
  result: RemoteRunResult | null;
  note: Note | null;
  tokenInput: string;
}

const EMPTY_RUNTIME: CardRuntime = {
  busy: false,
  stage: null,
  result: null,
  note: null,
  tokenInput: "",
};

function when(at: number | null): string {
  return at === null ? "" : new Date(at).toLocaleString();
}

function key(suffix: string): I18nKey {
  return `backup.remote.${suffix}` as I18nKey;
}

/** Reason code → {tone, text}. Unknown codes fall back to the raw code. */
function describeResult(
  t: ReturnType<typeof useI18n>,
  result: RemoteRunResult,
): Note {
  if (result.ok) {
    const text =
      result.status === "pushed"
        ? t(key("status.pushed"), { n: result.files, commit: (result.commit ?? "").slice(0, 7) })
        : result.status === "up-to-date"
          ? t(key("status.up-to-date"))
          : result.status === "no-changes"
            ? t(key("status.no-changes"))
            : t(key("status.empty-vault"));
    return { tone: "ok", text };
  }
  const reason = result.reason ?? "git-failed";
  const text = t(key(`reason.${reason}`));
  return {
    tone: reason === "large-files" || reason === "remote-ahead" ? "warn" : "err",
    text: result.message !== null && result.message !== "" ? `${text} — ${result.message}` : text,
  };
}

function describeCheck(t: ReturnType<typeof useI18n>, res: RemoteCheckResult): Note {
  if (res.ok) {
    return { tone: "ok", text: t(key("check.ok"), { repo: res.repo.path }) };
  }
  const detail = res.detail !== null && res.detail !== "" ? ` (${res.detail})` : "";
  return { tone: res.reason === "public" || res.reason === "internal" ? "warn" : "err", text: `${t(key(`reason.${res.reason}`))}${detail}` };
}

export function BackupSection() {
  const t = useI18n();
  const app = useApp();
  const settings = useStore(gitBackupSettings);
  /* Issue #405 (settings batch 2): incremental chain + post-write ZIP verification */
  const incremental = useStore(backupIncremental);
  const verifyZip = useStore(backupVerifyZip);

  const vaultPath = app.vault.getVaultPath();
  const desktop = isTauri() && vaultPath !== null;

  const [gitProbe, setGitProbe] = useState<GitProbe | null>(null);
  const [gitPathInput, setGitPathInput] = useState(settings.gitPath);
  const [probing, setProbing] = useState(false);
  const [runAllBusy, setRunAllBusy] = useState(false);
  const [runtime, setRuntime] = useState<Record<RemoteKind, CardRuntime>>({
    github: { ...EMPTY_RUNTIME },
    gitlab: { ...EMPTY_RUNTIME },
    huggingface: { ...EMPTY_RUNTIME },
  });

  const api = useMemo(() => tauriRepoApi(), []);
  const runner = useMemo(
    () => (desktop ? tauriGitRunner(settings.gitPath) : null),
    [desktop, settings.gitPath],
  );

  const patchRuntime = (kind: RemoteKind, patch: Partial<CardRuntime>) =>
    setRuntime((prev) => ({ ...prev, [kind]: { ...prev[kind], ...patch } }));

  const probeGit = async (path: string) => {
    if (!desktop || runner === null) return;
    setProbing(true);
    try {
      setGitProbe(await runner.probe(path));
    } catch (err) {
      setGitProbe({
        found: false,
        path: "",
        version: null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbing(false);
    }
  };

  // Probe once on open (the requirement's "detect on startup": the settings
  // section is where an unusable git has to become actionable).
  useEffect(() => {
    if (!desktop) return;
    void probeGit(settings.gitPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  // `backup:remote-all` opens this section and asks for one "back up all" run.
  // peek/clear are separate so a StrictMode double mount cannot run it twice.
  useEffect(() => {
    if (!desktop) return;
    if (!peekBackupRunAll()) return;
    clearBackupRunAll();
    void runAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  const applyGitPath = async (value: string) => {
    saveGitBackupSettings({ ...gitBackupSettings.get(), gitPath: value.trim() });
    await probeGit(value.trim());
  };

  /** The credential read can be declined (native unlock prompt) — that is not
   *  the same thing as "no token stored", so the two are reported apart. */
  const readToken = async (kind: RemoteKind): Promise<TokenRead> => {
    try {
      const token = await secretGet(remoteSecretName(kind));
      return token === null || token === "" ? { status: "missing" } : { status: "ok", token };
    } catch (err) {
      return { status: "denied", error: err instanceof Error ? err.message : String(err) };
    }
  };

  const persistResult = (kind: RemoteKind, result: RemoteRunResult) => {
    updateRemote(kind, {
      lastAt: result.at,
      lastStatus: result.status,
      lastReason: result.reason,
      lastMessage: result.message,
      lastCommit: result.commit,
      // Only a confirmed missing token changes hasToken; a declined unlock
      // leaves the stored-credential flag (and the Clear button) intact.
      hasToken: result.reason === "token-missing"
        ? false
        : gitBackupSettings.get().remotes[kind].hasToken,
    });
  };

  const runOne = async (
    kind: RemoteKind,
    opts: { allowLargeFiles?: boolean } = {},
  ): Promise<RemoteRunResult> => {
    const cfg = gitBackupSettings.get();
    if (runner === null || vaultPath === null) {
      const blocked: RemoteRunResult = {
        kind,
        ok: false,
        status: "failed",
        commit: null,
        files: 0,
        reason: "git-missing",
        message: null,
        largeFiles: [],
        at: Date.now(),
      };
      patchRuntime(kind, { busy: false, stage: null, result: blocked });
      return blocked;
    }
    const remote = cfg.remotes[kind];
    const read = await readToken(kind);
    if (read.status !== "ok") {
      const denied = read.status === "denied";
      const blocked: RemoteRunResult = {
        kind,
        ok: false,
        status: "failed",
        commit: null,
        files: 0,
        reason: denied ? "token-denied" : "token-missing",
        message: denied ? read.error : null,
        largeFiles: [],
        at: Date.now(),
      };
      persistResult(kind, blocked);
      patchRuntime(kind, { busy: false, stage: null, result: blocked });
      return blocked;
    }
    patchRuntime(kind, { busy: true, stage: "prepare", result: null, note: null });
    const result = await runRemoteBackup(
      {
        kind,
        url: remote.url,
        username: remote.username,
        token: read.token,
        gitPath: cfg.gitPath,
        allowLargeFiles: opts.allowLargeFiles === true,
        largeFileBytes: cfg.largeFileBytes,
        now: Date.now(),
      },
      {
        git: runner,
        api,
        workTree: vaultPath,
        onStage: (stage) => patchRuntime(kind, { stage }),
      },
    );
    persistResult(kind, result);
    patchRuntime(kind, { busy: false, stage: null, result });
    return result;
  };

  const checkOne = async (kind: RemoteKind) => {
    if (runner === null) return;
    const cfg = gitBackupSettings.get();
    const remote = cfg.remotes[kind];
    const read = await readToken(kind);
    if (read.status === "denied") {
      patchRuntime(kind, {
        busy: false,
        note: { tone: "err", text: `${t(key("reason.token-denied"))} — ${read.error}` },
      });
      return;
    }
    patchRuntime(kind, { busy: true, note: null });
    try {
      const res = await checkRemote(
        {
          kind,
          url: remote.url,
          username: remote.username,
          token: read.status === "ok" ? read.token : null,
          gitPath: cfg.gitPath,
          now: Date.now(),
        },
        { git: runner, api },
      );
      patchRuntime(kind, { busy: false, note: describeCheck(t, res) });
    } catch (err) {
      patchRuntime(kind, {
        busy: false,
        note: { tone: "err", text: err instanceof Error ? err.message : String(err) },
      });
    }
  };

  const enabledKinds = REMOTE_KINDS.filter((kind) => {
    const remote = settings.remotes[kind];
    return remote.enabled && remote.url.trim() !== "";
  });

  const runAll = async () => {
    if (runner === null) return;
    setRunAllBusy(true);
    try {
      await runAllEnabled(enabledKinds, (kind) => runOne(kind), Date.now());
      saveGitBackupSettings({ ...gitBackupSettings.get(), lastAllAt: Date.now() });
    } finally {
      setRunAllBusy(false);
    }
  };

  const saveToken = async (kind: RemoteKind, value: string) => {
    if (value.trim() === "") return;
    await secretSet(remoteSecretName(kind), value.trim());
    updateRemote(kind, { hasToken: true });
    patchRuntime(kind, { tokenInput: "", note: { tone: "ok", text: t(key("tokenSaved")) } });
  };

  const clearToken = async (kind: RemoteKind) => {
    const ok = await confirmAction(t(key("tokenClearConfirm")), t("settings.section.backup"));
    if (!ok) return;
    await secretDelete(remoteSecretName(kind)).catch(() => {});
    updateRemote(kind, { hasToken: false });
    patchRuntime(kind, { tokenInput: "", note: null });
  };

  return (
    <section>
      <h2 className="settings-heading">{t("settings.section.backup")}</h2>

      <div className="backup-block" data-testid="backup-local-block">
        <div className="settings-subheader">{t("backup.localHeading")}</div>
        <div className="settings-note">{t("backup.localDesc")}</div>
        <LocalZipBlock />
        <ScheduledBackupBlock />
        {/* Issue #405 (settings batch 2): optional incremental chain + read-back verification */}
        <div className="settings-card">
          <div className="setting-item">
            <div className="setting-info">
              <div className="setting-name">{t("settings.backupIncremental")}</div>
              <div className="setting-desc">{t("settings.backupIncrementalDesc")}</div>
            </div>
            <button
              className={`settings-toggle${incremental ? " is-on" : ""}`}
              role="switch"
              aria-checked={incremental}
              aria-label={t("settings.backupIncremental")}
              data-testid="settings-backup-incremental-toggle"
              onClick={() => setBackupIncremental(!incremental)}
            >
              <span className="settings-toggle-thumb" />
            </button>
          </div>
          <div className="setting-item">
            <div className="setting-info">
              <div className="setting-name">{t("settings.backupVerifyZip")}</div>
              <div className="setting-desc">{t("settings.backupVerifyZipDesc")}</div>
            </div>
            <button
              className={`settings-toggle${verifyZip ? " is-on" : ""}`}
              role="switch"
              aria-checked={verifyZip}
              aria-label={t("settings.backupVerifyZip")}
              data-testid="settings-backup-verify-zip-toggle"
              onClick={() => setBackupVerifyZip(!verifyZip)}
            >
              <span className="settings-toggle-thumb" />
            </button>
          </div>
        </div>
      </div>

      <div className="backup-block" data-testid="backup-remote-block">
        <div className="settings-subheader">{t("backup.remoteHeading")}</div>
        <div className="settings-note">{t("backup.remoteDesc")}</div>

        {!desktop && (
          <div className="backup-note backup-note-warn" data-testid="backup-remote-desktop-only">
            {t(key("desktopOnly"))}
          </div>
        )}

        {desktop && (
          <div className="settings-card backup-git-row">
            <div className="setting-item">
              <div className="setting-info">
                <div className="setting-name">{t(key("gitExecutable"))}</div>
                <div className="setting-desc">
                  {gitProbe === null
                    ? t(key("gitChecking"))
                    : gitProbe.found
                      ? t(key("gitFound"), { version: gitProbe.version ?? "git" })
                      : t(key("gitMissing"))}
                </div>
              </div>
              <div className="backup-inline">
                <input
                  type="text"
                  className="settings-text-input backup-git-path"
                  placeholder="C:\\Program Files\\Git\\cmd\\git.exe"
                  value={gitPathInput}
                  onChange={(e) => setGitPathInput(e.target.value)}
                  data-testid="backup-git-path"
                />
                <button
                  className="settings-action-btn"
                  disabled={probing}
                  onClick={() => void applyGitPath(gitPathInput)}
                  data-testid="backup-git-detect"
                >
                  {t(key("gitDetect"))}
                </button>
              </div>
            </div>
            {gitProbe !== null && !gitProbe.found && gitProbe.error !== null && (
              <div className="backup-note backup-note-warn">{gitProbe.error}</div>
            )}
          </div>
        )}

        {REMOTE_KINDS.map((kind) => (
          <RemoteCard
            key={kind}
            kind={kind}
            remote={settings.remotes[kind]}
            runtime={runtime[kind]}
            desktop={desktop}
            largeFileBytes={settings.largeFileBytes}
            onToggle={(enabled) => updateRemote(kind, { enabled })}
            onUrl={(url) => updateRemote(kind, { url })}
            onUsername={(username) => updateRemote(kind, { username })}
            onTokenInput={(tokenInput) => patchRuntime(kind, { tokenInput })}
            onSaveToken={() => void saveToken(kind, runtime[kind].tokenInput)}
            onClearToken={() => void clearToken(kind)}
            onCheck={() => void checkOne(kind)}
            onRun={() => void runOne(kind)}
            onAcceptLarge={() => void runOne(kind, { allowLargeFiles: true })}
          />
        ))}

        <div className="backup-actions">
          <button
            className="settings-action-btn backup-primary"
            disabled={!desktop || runAllBusy || enabledKinds.length === 0}
            onClick={() => void runAll()}
            data-testid="backup-run-all"
          >
            {runAllBusy ? t(key("running")) : t(key("runAll"))}
          </button>
          <span className="settings-note">
            {settings.lastAllAt === null
              ? t(key("neverAll"))
              : t(key("lastAll"), { when: when(settings.lastAllAt) })}
          </span>
        </div>
      </div>
    </section>
  );
}

function RemoteCard({
  kind,
  remote,
  runtime,
  desktop,
  largeFileBytes,
  onToggle,
  onUrl,
  onUsername,
  onTokenInput,
  onSaveToken,
  onClearToken,
  onCheck,
  onRun,
  onAcceptLarge,
}: {
  kind: RemoteKind;
  remote: RemoteSettings;
  runtime: CardRuntime;
  desktop: boolean;
  largeFileBytes: number;
  onToggle: (enabled: boolean) => void;
  onUrl: (url: string) => void;
  onUsername: (username: string) => void;
  onTokenInput: (value: string) => void;
  onSaveToken: () => void;
  onClearToken: () => void;
  onCheck: () => void;
  onRun: () => void;
  onAcceptLarge: () => void;
}) {
  const t = useI18n();
  const parsed = remote.url.trim() === "" ? null : parseRemoteUrl(kind, remote.url);
  const urlInvalid = parsed !== null && !parsed.ok;
  const result = runtime.result;
  const note = result !== null ? describeResult(t, result) : runtime.note;
  const disabled = !desktop || runtime.busy;

  return (
    <div
      className={`settings-card backup-card${remote.enabled ? " is-enabled" : ""}`}
      data-testid={`backup-card-${kind}`}
    >
      <div className="setting-item backup-card-head">
        <div className="setting-info">
          <div className="setting-name">
            {t(key(`name.${kind}`))}
            <span className={`backup-badge${remote.hasToken ? " is-on" : ""}`}>
              {remote.hasToken ? t(key("tokenSet")) : t(key("tokenUnset"))}
            </span>
          </div>
          <div className="setting-desc">{t(key(`hint.${kind}`))}</div>
        </div>
        <label className="backup-switch">
          <input
            type="checkbox"
            checked={remote.enabled}
            onChange={(e) => onToggle(e.target.checked)}
            data-testid={`backup-enable-${kind}`}
          />
          <span>{t(key("enable"))}</span>
        </label>
      </div>

      <div className="setting-item setting-item-stacked">
        <div className="setting-info">
          <div className="setting-name">{t(key("url"))}</div>
        </div>
        <input
          type="text"
          className={`settings-text-input${urlInvalid ? " is-invalid" : ""}`}
          placeholder={t(key(`urlPlaceholder.${kind}`))}
          value={remote.url}
          onChange={(e) => onUrl(e.target.value)}
          spellCheck={false}
          data-testid={`backup-url-${kind}`}
        />
        {urlInvalid && parsed !== null && !parsed.ok && (
          <div className="backup-note backup-note-warn">{t(key(`reason.${parsed.reason}`))}</div>
        )}
      </div>

      {kind === "huggingface" && (
        <div className="setting-item">
          <div className="setting-info">
            <div className="setting-name">{t(key("username"))}</div>
            <div className="setting-desc">{t(key("usernameHint"))}</div>
          </div>
          <input
            type="text"
            className="settings-text-input"
            value={remote.username}
            onChange={(e) => onUsername(e.target.value)}
            spellCheck={false}
            data-testid="backup-username-huggingface"
          />
        </div>
      )}

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t(key("token"))}</div>
          <div className="setting-desc">{t(key("tokenHint"))}</div>
        </div>
        <div className="backup-inline">
          <input
            type="password"
            className="settings-text-input backup-token"
            placeholder={remote.hasToken ? "••••••••" : t(key("tokenPlaceholder"))}
            value={runtime.tokenInput}
            onChange={(e) => onTokenInput(e.target.value)}
            autoComplete="off"
            data-testid={`backup-token-${kind}`}
          />
          <button
            className="settings-action-btn"
            disabled={runtime.tokenInput.trim() === ""}
            onClick={onSaveToken}
            data-testid={`backup-token-save-${kind}`}
          >
            {t(key("tokenSave"))}
          </button>
          <button
            className="settings-action-btn"
            disabled={!remote.hasToken}
            onClick={onClearToken}
            data-testid={`backup-token-clear-${kind}`}
          >
            {t(key("tokenClear"))}
          </button>
        </div>
      </div>

      <div className="setting-item backup-card-actions">
        <div className="setting-info">
          <div className="setting-desc">
            {runtime.busy && runtime.stage !== null
              ? t(key(`stage.${runtime.stage}`))
              : remote.lastAt === null
                ? t(key("never"))
                : t(key("last"), {
                    when: when(remote.lastAt),
                    status: t(key(`status.${remote.lastStatus === "never" ? "no-changes" : remote.lastStatus}`)),
                  })}
          </div>
        </div>
        <div className="backup-inline">
          <button
            className="settings-action-btn"
            disabled={disabled || remote.url.trim() === ""}
            onClick={onCheck}
            data-testid={`backup-check-${kind}`}
          >
            <Icon name="check" size={14} /> {t(key("check"))}
          </button>
          <button
            className="settings-action-btn backup-primary"
            disabled={disabled || remote.url.trim() === ""}
            onClick={onRun}
            data-testid={`backup-run-${kind}`}
          >
            {runtime.busy ? t(key("running")) : t(key("run"))}
          </button>
        </div>
      </div>

      {note !== null && (
        <div className={`backup-note backup-note-${note.tone}`} data-testid={`backup-note-${kind}`}>
          {note.text}
        </div>
      )}

      {result !== null && result.reason === "large-files" && result.largeFiles.length > 0 && (
        <div className="backup-large" data-testid={`backup-large-${kind}`}>
          <div className="settings-note">
            {t(key("largeHint"), {
              size: formatSize(largeFileBytes),
              n: result.largeFiles.length,
            })}
          </div>
          <ul>
            {result.largeFiles.slice(0, 10).map((file) => (
              <li key={file.path}>
                {file.path} — {formatSize(file.size)}
              </li>
            ))}
          </ul>
          <button
            className="settings-action-btn"
            disabled={disabled}
            onClick={onAcceptLarge}
            data-testid={`backup-accept-large-${kind}`}
          >
            {t(key("largeConfirm"), { n: result.largeFiles.length })}
          </button>
        </div>
      )}
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/* ---------------------------- ZIP (existing) ---------------------------- */

function LocalZipBlock() {
  const t = useI18n();
  const app = useApp();
  const stored = useStore(backupSettings);
  const incremental = useStore(backupIncremental);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);

  const choose = async () => {
    const picked = await pickBackupDir(stored.dir);
    if (picked === null) return;
    const check = checkBackupDir(picked.dir, app.vault.getVaultPath());
    if (!check.ok) {
      setNote({ tone: "err", text: t("backup.badDir") });
      return;
    }
    saveBackupSettings({ ...backupSettings.get(), dir: picked.dir, dirToken: picked.token });
    setNote(null);
  };

  const run = async () => {
    const cfg = backupSettings.get();
    if (cfg.dir === null) {
      setNote({ tone: "err", text: t("backup.noDir") });
      return;
    }
    setBusy(true);
    setNote(null);
    try {
      const grant = await resolveBackupDir(cfg.dir);
      if (grant === null) {
        setNote({ tone: "err", text: t("backup.dirReapprove") });
        return;
      }
      saveBackupSettings({ ...backupSettings.get(), dir: grant.dir, dirToken: grant.token });
      const result = await runBackup(app.vault, tauriBackupIO(), {
        dir: grant.dir,
        dirToken: grant.token,
        keep: cfg.keep,
        now: Date.now(),
      });
      if (!result.ok) {
        setNote(result.reason === "busy"
          ? { tone: "warn", text: t("backup.running") }
          : { tone: "err", text: t("backup.failed", { reason: result.reason }) });
        return;
      }
      const done = t("backup.done", { name: result.name, n: result.documents });
      setNote(
        result.warning === "chain-broken"
          ? { tone: "warn", text: `${done} ${t("backup.chainBrokenFull")}` }
          : { tone: "ok", text: done },
      );
    } catch (err) {
      setNote({ tone: "err", text: t("backup.failed", { reason: err instanceof Error ? err.message : String(err) }) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-card backup-zip-card" data-testid="backup-zip-card">
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.localFolder")}</div>
          <div className="setting-desc">
            {stored.dir ?? t("backup.localNone")}
            {stored.lastAt !== null && (
              <>
                <br />
                {t("backup.localLast", {
                  when: when(stored.lastAt),
                  name: stored.lastName ?? "",
                })}
              </>
            )}
          </div>
        </div>
        <div className="backup-inline">
          <button
            className="settings-action-btn"
            onClick={() => void choose()}
            data-testid="backup-zip-choose"
          >
            {t("backup.localChoose")}
          </button>
          <button
            className="settings-action-btn backup-primary"
            disabled={busy || stored.dir === null}
            onClick={() => void run()}
            data-testid="backup-zip-run"
          >
            {busy ? t("backup.running") : t("backup.localRun")}
          </button>
        </div>
      </div>
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.localKeep")}</div>
          <div className="setting-desc">{t("backup.localKeepDesc")}</div>
        </div>
        <input
          type="number"
          min={1}
          max={100}
          className="settings-text-input backup-keep"
          value={stored.keep}
          onChange={(e) => {
            const keep = Number(e.target.value);
            if (!Number.isFinite(keep)) return;
            saveBackupSettings({
              ...backupSettings.get(),
              keep: Math.min(100, Math.max(1, Math.round(keep))),
            });
          }}
          data-testid="backup-zip-keep"
        />
      </div>
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.incrementalLabel")}</div>
          <div className="setting-desc">{t("backup.incrementalDesc")}</div>
        </div>
        <button
          className={`settings-toggle${incremental ? " is-on" : ""}`}
          role="switch"
          aria-checked={incremental}
          aria-label={t("backup.incrementalLabel")}
          data-testid="settings-backup-incremental"
          onClick={() => saveBackupIncremental(!incremental)}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>
      {note !== null && (
        <div className={`backup-note backup-note-${note.tone}`} data-testid="backup-zip-note">
          {note.text}
        </div>
      )}
    </div>
  );
}

/* --------------------- scheduled / encrypted / restore (PR #137) --------------------- */

/** Conflict preview for one entry: text diff, or the binary overwrite prompt. */
interface RestorePreview {
  path: string;
  binary: boolean;
  /** null while a text diff is loading; binary previews never load one. */
  diff: DiffLine[] | null;
  error: string | null;
}

/** A classified archive waiting for the user's selection (#401). */
interface RestorePlanState {
  token: string;
  dir: string;
  opened: RestoreArchive;
  entries: RestoreEntry[];
  /** Non-conflict entries ticked for a create-only write. */
  checked: Record<string, boolean>;
  /** Conflicting entries the user explicitly approved to overwrite. */
  approved: Record<string, boolean>;
  preview: RestorePreview | null;
  /** Non-null when an incremental chain replay degraded to a partial chain. */
  chainWarning?: string | null;
}

/**
 * The #137 additions to the off-disk backup channel: a daily/weekly schedule
 * (evaluated by App.tsx while the app is open), AES-GCM encrypted archives with
 * a one-time recovery code, and restore-to-directory. Restore is selective
 * since #401: every entry is labelled new / conflict / identical against the
 * target, only ticked entries are written, and a conflict is overwritten only
 * after its diff (or binary overwrite prompt) was shown and approved.
 * It shares `backupSettings` (and therefore the folder chosen in
 * `LocalZipBlock`) with the plain ZIP path.
 */
function ScheduledBackupBlock() {
  const t = useI18n();
  const app = useApp();
  const settings = useStore(backupSettings);

  const patchSchedule = (patch: Partial<BackupSchedule>) => {
    saveBackupSettings({
      ...backupSettings.get(),
      schedule: { ...backupSettings.get().schedule, ...patch },
    });
  };

  const decision = evaluateSchedule(settings.schedule, Date.now(), settings.lastAt);
  const lastText = settings.lastAt !== null ? new Date(settings.lastAt).toLocaleString() : t("backup.neverBackedUp");
  const pad = (n: number) => String(n).padStart(2, "0");

  const [notice, setNotice] = useState<string | null>(null);
  const [encryptPw, setEncryptPw] = useState("");
  const [encrypting, setEncrypting] = useState(false);
  const [shownCode, setShownCode] = useState<string | null>(null);
  const [restorePw, setRestorePw] = useState("");
  const [restoreCode, setRestoreCode] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [plan, setPlan] = useState<RestorePlanState | null>(null);

  const resolveDir = async (): Promise<BackupDirGrant | null> => {
    if (settings.dir) {
      const grant = await resolveBackupDir(settings.dir);
      if (grant) return grant;
    }
    const picked = await pickBackupDir(null);
    if (picked === null) return null;
    return checkBackupDir(picked.dir, app.vault.getVaultPath()).ok ? picked : null;
  };

  const onEncrypt = async () => {
    if (encryptPw === "" || encrypting) return;
    try {
      const grant = await resolveDir();
      if (!grant) {
        setNotice(t("backup.noDir"));
        return;
      }
      setEncrypting(true);
      setNotice(null);
      const code = generateRecoveryCode();
      saveBackupSettings({ ...backupSettings.get(), dir: grant.dir, dirToken: grant.token });
      const result = await runEncryptedBackup(app.vault, tauriBackupIO(), {
        dir: grant.dir,
        dirToken: grant.token,
        keep: settings.keep,
        now: Date.now(),
      }, { password: encryptPw, recoveryCode: code });
      if (!result.ok) {
        setNotice(result.reason === "busy" ? t("backup.running") : t("backup.encryptFailed", { reason: result.reason }));
        return;
      }
      setShownCode(code);
      setEncryptPw("");
      const done = t("backup.encryptDone", { name: result.name });
      setNotice(result.warning === "chain-broken" ? `${done} ${t("backup.chainBrokenFull")}` : done);
    } catch (err) {
      setNotice(t("backup.encryptFailed", { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setEncrypting(false);
    }
  };

  /** Pick an archive (or a chain of them) + target folder, then label every entry. */
  const onRestore = async () => {
    if (restoring || analyzing) return;
    const input = document.createElement("input");
    input.type = "file";
    // Issue #402: a chain restore picks the latest archive together with its
    // chain partners (baseline + increments); a single legacy archive still works.
    input.multiple = true;
    const picked = await new Promise<File[] | null>((resolve) => {
      input.addEventListener("change", () => resolve(input.files && input.files.length > 0 ? [...input.files] : null));
      input.addEventListener("cancel", () => resolve(null));
      document.body.appendChild(input);
      input.click();
    });
    input.remove();
    if (!picked) return;

    const grant = await restorePickDir(null);
    if (!grant) return;
    if (!checkBackupDir(grant.dir, app.vault.getVaultPath()).ok) {
      setNotice(t("backup.badDir"));
      return;
    }

    setAnalyzing(true);
    setNotice(null);
    setPlan(null);
    try {
      const io = tauriRestoreIO();
      const credential = {
        password: restorePw || undefined,
        recoveryCode: restoreCode || undefined,
      };
      // Phase 1 (#401/#402): open the selected archive(s) for entry names only.
      // A single legacy archive opens directly; multiple archives are replayed
      // as an incremental chain ending at the newest one into a single lazy
      // handle. Then compare one entry at a time against the target. Nothing is
      // written until the user picks files and approves any overwrites.
      let opened: RestoreArchive;
      let chainWarning: string | null = null;
      if (picked.length > 1 || (picked.length === 1 && typeof picked[0]!.name === "string")) {
        const members: OpenedChainMember[] = [];
        for (const file of picked) {
          const member = await openRestoreArchive(new Uint8Array(await file.arrayBuffer()), credential);
          members.push({
            name: file.name,
            relPaths: member.relPaths,
            readEntry: member.readEntry,
            manifest: await readArchiveManifest(member),
          });
        }
        const chainPlan = resolveChainReplay(members);
        opened = await replayChain(members, chainPlan.chain);
        chainWarning =
          chainPlan.broken !== null
            ? t("backup.restoreChainBroken", {
                reason: t(`backup.chainBroken.${chainPlan.broken}` as I18nKey),
              })
            : null;
      } else {
        opened = await openRestoreArchive(new Uint8Array(await picked[0]!.arrayBuffer()), credential);
      }
      if (typeof io.readExisting !== "function") {
        // Probe-only backend (#402): no per-entry inspection, so confirm the
        // replayed chain up front and write it without the selective plan.
        const probe = await io.probe(grant.token, opened.relPaths);
        const confirmMsg = t("backup.restorePlanConfirm", {
          fresh: probe.newCount,
          overwrite: probe.conflictCount,
          dir: grant.dir,
        });
        const approved = await confirmAction(confirmMsg, t("backup.restoreAction"));
        if (!approved) {
          setNotice(t("backup.restoreCancelled"));
          return;
        }
        const summary = await restoreEntries(grant.token, opened, io);
        const prefix = chainWarning !== null ? `${chainWarning} ` : "";
        setNotice(
          prefix +
            (summary.skipped > 0
              ? t("backup.restoreDoneSkipped", {
                  written: summary.written,
                  skipped: summary.skipped,
                  dir: grant.dir,
                })
              : t("backup.restoreDone", { n: summary.written, dir: grant.dir })),
        );
        return;
      }
      const entries = await classifyRestoreEntries(opened, grant.token, io);
      const checked: Record<string, boolean> = {};
      for (const entry of entries) {
        if (entry.status === "new") checked[entry.path] = true;
      }
      setPlan({
        token: grant.token,
        dir: grant.dir,
        opened,
        entries,
        checked,
        approved: {},
        preview: null,
        chainWarning,
      });
    } catch (err) {
      setNotice(t("backup.restoreFailed", { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setAnalyzing(false);
      setRestorePw("");
      setRestoreCode("");
    }
  };

  const patchPreview = (path: string, patch: Partial<RestorePreview>) => {
    setPlan((prev) => {
      if (prev === null || prev.preview === null || prev.preview.path !== path) return prev;
      return { ...prev, preview: { ...prev.preview, ...patch } };
    });
  };

  /** Show what overwriting would change. Binary files only get the prompt. */
  const openPreview = async (entry: RestoreEntry) => {
    if (plan === null) return;
    const { token, opened } = plan;
    setPlan((prev) =>
      prev === null
        ? prev
        : { ...prev, preview: { path: entry.path, binary: entry.binary, diff: null, error: null } },
    );
    if (entry.binary) return;
    try {
      const existing = await tauriRestoreIO().readExisting(token, entry.path, RESTORE_COMPARE_MAX_BYTES);
      const archived = new TextDecoder().decode(await opened.readEntry(entry.path));
      if (existing.bytes === null) {
        // Over the compare cap (or unreadable): stay conservative, no diff.
        patchPreview(entry.path, { diff: null, error: t("backup.restoreDiffUnavailable") });
        return;
      }
      const diff = diffText(new TextDecoder().decode(existing.bytes), archived);
      patchPreview(entry.path, { diff, error: null });
    } catch (err) {
      patchPreview(entry.path, { diff: null, error: err instanceof Error ? err.message : String(err) });
    }
  };

  const toggleEntry = (entry: RestoreEntry) => {
    if (plan === null) return;
    // An identical file has nothing to restore: re-writing it would only be
    // counted as skipped by the create-only backend.
    if (entry.status === "same") return;
    if (entry.status === "conflict") {
      // Conflicts are never ticked directly: revoke an approval, or open the
      // preview and let the user decide there.
      if (plan.approved[entry.path] === true) {
        setPlan({ ...plan, approved: { ...plan.approved, [entry.path]: false } });
        return;
      }
      void openPreview(entry);
      return;
    }
    setPlan({ ...plan, checked: { ...plan.checked, [entry.path]: !plan.checked[entry.path] } });
  };

  const decideOverwrite = (path: string, approve: boolean) => {
    setPlan((prev) =>
      prev === null
        ? prev
        : {
            ...prev,
            approved: { ...prev.approved, [path]: approve },
            preview: prev.preview?.path === path ? null : prev.preview,
          },
    );
  };

  const runSelected = async () => {
    if (plan === null || restoring) return;
    const fresh = plan.entries
      .filter((entry) => entry.status === "new" && plan.checked[entry.path] === true)
      .map((entry) => entry.path);
    const overwrites = plan.entries
      .filter((entry) => entry.status === "conflict" && plan.approved[entry.path] === true)
      .map((entry) => entry.path);
    const total = fresh.length + overwrites.length;
    if (total === 0) return;
    const approved = await confirmAction(
      t("backup.restorePlanConfirm", { fresh: fresh.length, overwrite: overwrites.length, dir: plan.dir }),
      t("backup.restoreAction"),
    );
    if (!approved) {
      setNotice(t("backup.restoreCancelled"));
      return;
    }
    setRestoring(true);
    setNotice(null);
    try {
      // DocumentManager discipline: land pending editor saves before any write.
      if (app.documents) await app.documents.flushAll();
      const io = tauriRestoreIO();
      // Mandatory native gate in the backend: renderer script cannot approve.
      const gate = await io.confirm(plan.token, total, overwrites.length);
      if (!gate) {
        // A declined native dialog releases the backend session.
        setPlan(null);
        setNotice(t("backup.restoreCancelled"));
        return;
      }
      // Phase 2: write one selected entry at a time; create-only unless the
      // entry was explicitly approved for overwrite.
      const summary = await restoreSelectedEntries(plan.token, plan.opened, io, {
        paths: fresh,
        overwrite: overwrites,
      });
      const overwritten = summary.overwritten ?? 0;
      let text: string;
      if (overwritten > 0) {
        text = t("backup.restoreDoneOverwritten", { written: summary.written, overwritten, dir: plan.dir });
        if (summary.undoDir !== undefined && summary.undoDir !== null && summary.undoDir !== "") {
          text = `${text}. ${t("backup.restoreUndoHint", { dir: summary.undoDir })}`;
        }
      } else if (summary.skipped > 0) {
        text = t("backup.restoreDoneSkipped", { written: summary.written, skipped: summary.skipped, dir: plan.dir });
      } else {
        text = t("backup.restoreDone", { n: summary.written, dir: plan.dir });
      }
      if (plan.chainWarning) text = `${plan.chainWarning} ${text}`;
      setNotice(text);
      setPlan(null);
    } catch (err) {
      setNotice(t("backup.restoreFailed", { reason: err instanceof Error ? err.message : String(err) }));
    } finally {
      setRestoring(false);
    }
  };

  const preview = plan !== null ? plan.preview : null;
  const planCounts =
    plan === null
      ? { fresh: 0, conflict: 0, same: 0 }
      : {
          fresh: plan.entries.filter((entry) => entry.status === "new").length,
          conflict: plan.entries.filter((entry) => entry.status === "conflict").length,
          same: plan.entries.filter((entry) => entry.status === "same").length,
        };
  const selectedCount =
    plan === null
      ? 0
      : plan.entries.filter((entry) => {
          if (entry.status === "new") return plan.checked[entry.path] === true;
          if (entry.status === "conflict") return plan.approved[entry.path] === true;
          return false;
        }).length;

  return (
    <div className="settings-card backup-scheduled-card" data-testid="backup-scheduled-card">
      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.scheduleLabel")}</div>
          <div className="setting-desc">{t("backup.scheduleDesc")}</div>
        </div>
        <button
          className={`settings-toggle${settings.schedule.enabled ? " is-on" : ""}`}
          role="switch"
          aria-checked={settings.schedule.enabled}
          aria-label={t("backup.scheduleLabel")}
          data-testid="settings-backup-schedule-toggle"
          onClick={() => patchSchedule({ enabled: !settings.schedule.enabled })}
        >
          <span className="settings-toggle-thumb" />
        </button>
      </div>

      {settings.schedule.enabled && (
        <div className="settings-card">
          <div className="setting-item">
            <div className="setting-info">
              <div className="setting-name">{t("backup.frequencyLabel")}</div>
            </div>
            <select
              className="settings-text-input"
              value={settings.schedule.frequency}
              aria-label={t("backup.frequencyLabel")}
              data-testid="settings-backup-frequency"
              onChange={(e) => patchSchedule({ frequency: e.target.value as BackupSchedule["frequency"] })}
            >
              <option value="daily">{t("backup.frequencyDaily")}</option>
              <option value="weekly">{t("backup.frequencyWeekly")}</option>
            </select>
          </div>

          {settings.schedule.frequency === "weekly" && (
            <div className="setting-item">
              <div className="setting-info">
                <div className="setting-name">{t("backup.weekdayLabel")}</div>
              </div>
              <select
                className="settings-text-input"
                value={settings.schedule.weekday}
                aria-label={t("backup.weekdayLabel")}
                data-testid="settings-backup-weekday"
                onChange={(e) => patchSchedule({ weekday: Number(e.target.value) })}
              >
                {[0, 1, 2, 3, 4, 5, 6].map((w) => (
                  <option key={w} value={w}>{t(`backup.weekday.${w}` as I18nKey)}</option>
                ))}
              </select>
            </div>
          )}

          <div className="setting-item">
            <div className="setting-info">
              <div className="setting-name">{t("backup.timeLabel")}</div>
            </div>
            <div className="ai-preset-row">
              <select
                className="settings-text-input"
                value={settings.schedule.hour}
                aria-label={`${t("backup.timeLabel")} (hh)`}
                data-testid="settings-backup-hour"
                onChange={(e) => patchSchedule({ hour: Number(e.target.value) })}
              >
                {Array.from({ length: 24 }, (_, i) => (
                  <option key={i} value={i}>{pad(i)}</option>
                ))}
              </select>
              <select
                className="settings-text-input"
                value={settings.schedule.minute}
                aria-label={`${t("backup.timeLabel")} (mm)`}
                data-testid="settings-backup-minute"
                onChange={(e) => patchSchedule({ minute: Number(e.target.value) })}
              >
                {Array.from({ length: 60 }, (_, i) => (
                  <option key={i} value={i}>{pad(i)}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.lastBackup", { time: lastText })}</div>
          {decision.missed && (
            <div className="setting-desc">{t("backup.missed", { time: lastText })}</div>
          )}
        </div>
      </div>

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.encryptPasswordLabel")}</div>
          <div className="setting-desc">{t("backup.encryptPasswordHint")}</div>
        </div>
        <div className="ai-preset-row">
          <input
            type="password"
            className="settings-text-input"
            value={encryptPw}
            aria-label={t("backup.encryptPasswordLabel")}
            data-testid="settings-backup-encrypt-pw"
            onChange={(e) => setEncryptPw(e.target.value)}
          />
          <button
            className="settings-action-btn"
            disabled={encryptPw === "" || encrypting}
            onClick={() => void onEncrypt()}
            data-testid="settings-backup-encrypt-btn"
          >
            {t("backup.encryptAction")}
          </button>
        </div>
      </div>

      {shownCode !== null && (
        <div className="settings-card" data-testid="settings-backup-recovery-code">
          <div className="setting-name">{t("backup.recoveryCodeTitle")}</div>
          <div className="setting-desc">{t("backup.recoveryCodeHint")}</div>
          <div className="settings-backup-code" style={{ fontFamily: "monospace" }}>{shownCode}</div>
        </div>
      )}

      <div className="setting-item">
        <div className="setting-info">
          <div className="setting-name">{t("backup.restoreCredentialLabel")}</div>
        </div>
        <div className="ai-preset-row">
          <input
            type="password"
            className="settings-text-input"
            value={restorePw}
            placeholder={t("backup.restorePasswordPlaceholder")}
            aria-label={t("backup.restorePasswordPlaceholder")}
            data-testid="settings-backup-restore-pw"
            onChange={(e) => setRestorePw(e.target.value)}
          />
          <input
            type="text"
            className="settings-text-input"
            value={restoreCode}
            placeholder={t("backup.restoreCodePlaceholder")}
            aria-label={t("backup.restoreCodePlaceholder")}
            data-testid="settings-backup-restore-code"
            onChange={(e) => setRestoreCode(e.target.value)}
          />
          <button
            className="settings-action-btn"
            disabled={restoring || analyzing}
            onClick={() => void onRestore()}
            data-testid="settings-backup-restore-btn"
          >
            {t("backup.restoreAction")}
          </button>
        </div>
      </div>

      {analyzing && (
        <div className="setting-desc" role="status" data-testid="restore-plan-analyzing">
          {t("backup.restoreAnalyzing")}
        </div>
      )}

      {plan !== null && (
        <div className="backup-restore-plan" data-testid="restore-plan">
          <div className="setting-name">{t("backup.restorePlanTitle", { dir: plan.dir })}</div>
          <div className="setting-desc">{t("backup.restorePlanHint", { n: plan.entries.length })}</div>
          <div className="backup-restore-counts" data-testid="restore-plan-counts">
            {t("backup.restorePlanCounts", planCounts)}
          </div>

          <ul className="backup-restore-list">
            {plan.entries.map((entry) => {
              const approved = entry.status === "conflict" && plan.approved[entry.path] === true;
              const checked = entry.status === "conflict" ? approved : plan.checked[entry.path] === true;
              return (
                <li
                  key={entry.path}
                  className={`backup-restore-row${checked ? " is-selected" : ""}`}
                  data-testid="restore-entry"
                  data-path={entry.path}
                  data-status={entry.status}
                >
                  <label className="backup-restore-check">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={entry.status === "same"}
                      onChange={() => toggleEntry(entry)}
                      aria-label={entry.path}
                    />
                    <span className="backup-restore-path">{entry.path}</span>
                  </label>
                  <span
                    className={`backup-restore-status backup-restore-status-${entry.status}`}
                    data-testid="restore-entry-status"
                  >
                    {t(`backup.restoreStatus.${entry.status}` as I18nKey)}
                  </span>
                  {entry.status === "conflict" && (
                    <button
                      type="button"
                      className="backup-restore-link"
                      onClick={() => void openPreview(entry)}
                      data-testid="restore-entry-preview"
                    >
                      {entry.binary ? t("backup.restoreBinaryAction") : t("backup.restoreDiffAction")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>

          {preview !== null && (
            <div className="backup-restore-preview" data-testid="restore-preview">
              <div className="backup-restore-preview-head">
                <span className="backup-restore-path" data-testid="restore-preview-path">{preview.path}</span>
                {!preview.binary && <span className="setting-desc">{t("backup.restorePreviewTarget")}</span>}
              </div>
              {preview.binary ? (
                <div className="settings-note" data-testid="restore-preview-binary">
                  {t("backup.restoreBinaryHint")}
                </div>
              ) : preview.error !== null ? (
                <div className="backup-note backup-note-warn" data-testid="restore-preview-error">
                  {preview.error}
                </div>
              ) : preview.diff === null ? (
                <div className="settings-note" data-testid="restore-preview-loading">
                  {t("backup.restoreDiffLoading")}
                </div>
              ) : preview.diff.every((line) => line.kind === "context") ? (
                <div className="settings-note" data-testid="restore-preview-same">
                  {t("backup.restoreDiffSame")}
                </div>
              ) : (
                <pre className="backup-restore-diff" data-testid="restore-diff">
                  {preview.diff.map((line, i) => (
                    <div
                      key={i}
                      className={`backup-restore-diff-line backup-restore-diff-${line.kind}`}
                      data-kind={line.kind}
                    >
                      {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                      {line.text}
                    </div>
                  ))}
                </pre>
              )}
              <div className="backup-inline">
                <button
                  type="button"
                  className="settings-action-btn backup-primary"
                  onClick={() => decideOverwrite(preview.path, true)}
                  data-testid="restore-preview-overwrite"
                >
                  {t("backup.restoreOverwriteBtn")}
                </button>
                <button
                  type="button"
                  className="settings-action-btn"
                  onClick={() => decideOverwrite(preview.path, false)}
                  data-testid="restore-preview-keep"
                >
                  {t("backup.restoreKeepBtn")}
                </button>
              </div>
            </div>
          )}

          <div className="backup-actions">
            <button
              type="button"
              className="settings-action-btn backup-primary"
              disabled={restoring || selectedCount === 0}
              onClick={() => void runSelected()}
              data-testid="restore-plan-run"
            >
              {t("backup.restorePlanRun", { n: selectedCount })}
            </button>
            <button
              type="button"
              className="settings-action-btn"
              disabled={restoring}
              onClick={() => setPlan(null)}
              data-testid="restore-plan-cancel"
            >
              {t("backup.restorePlanCancel")}
            </button>
          </div>
        </div>
      )}

      {notice !== null && (
        <div className="setting-desc" role="status" data-testid="backup-restore-notice">{notice}</div>
      )}
    </div>
  );
}
