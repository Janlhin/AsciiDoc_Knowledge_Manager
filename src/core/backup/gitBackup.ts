/**
 * T-064 — remote repository backup over git ("three remotes": GitHub, GitLab,
 * Hugging Face datasets).
 *
 * This is a SECOND, parallel channel next to the off-disk ZIP backup in
 * `src/core/backup.ts`. It never changes what that one does: same vault, same
 * documents, different transport (incremental git push instead of a fresh ZIP).
 *
 * Shape of the feature:
 *   - each remote (github / gitlab / huggingface) is independent: enable any
 *     subset, no primary/secondary relationship, no "push to all three or none";
 *   - transport is `git push` of a snapshot commit. The repository lives in the
 *     app data directory — `git --git-dir=<appdata>/repos/<id>/.git
 *     --work-tree=<vault>` — so a backup never drops a `.git` folder (or any
 *     other file) into the user's vault;
 *   - no encryption, but a HARD private-repository gate: the remote is asked
 *     for its own visibility before the first byte of any push, and a public
 *     repository is refused outright (never "push first, flip private later").
 *
 * Deliberate non-goals: no force push, no merge / conflict resolution, no
 * background daemon. When the remote has commits this vault does not have we
 * stop and report instead of overwriting anything.
 *
 * Everything that needs the outside world (git process, HTTP, secrets) is
 * injected, so the whole flow is unit-testable without Tauri or a network.
 */
import { Store } from "../store";

export type RemoteKind = "github" | "gitlab" | "huggingface";

/** Fixed display/iteration order (matches the settings cards). */
export const REMOTE_KINDS: readonly RemoteKind[] = ["github", "gitlab", "huggingface"];

/** Files at or above this size are listed before the first push (100 MB). */
export const DEFAULT_LARGE_FILE_BYTES = 100 * 1024 * 1024;

/** Branch this channel always pushes to. The user can rename it later by hand. */
export const BACKUP_BRANCH = "main";

/* -------------------------------- settings ------------------------------- */

export const STORAGE_KEY = "adkm.gitBackup";

export interface RemoteSettings {
  enabled: boolean;
  /** Repository as typed by the user (URL, `owner/name`, or HF dataset path). */
  url: string;
  /** Hugging Face only: the account whose token this is. */
  username: string;
  /** Whether a token is stored — the token itself never enters the config. */
  hasToken: boolean;
  lastAt: number | null;
  lastStatus: RemoteRunStatus | "never";
  lastReason: RemoteRunReason | null;
  /** Redacted, human-readable detail for the last failure (never a token). */
  lastMessage: string | null;
  lastCommit: string | null;
}

export interface GitBackupSettings {
  /** Explicit `git` path; "" means "look it up on PATH". */
  gitPath: string;
  largeFileBytes: number;
  remotes: Record<RemoteKind, RemoteSettings>;
  lastAllAt: number | null;
}

export function remoteSecretName(kind: RemoteKind): string {
  return `git-backup:${kind}`;
}

export function defaultRemote(): RemoteSettings {
  return {
    enabled: false,
    url: "",
    username: "",
    hasToken: false,
    lastAt: null,
    lastStatus: "never",
    lastReason: null,
    lastMessage: null,
    lastCommit: null,
  };
}

export function defaultSettings(): GitBackupSettings {
  return {
    gitPath: "",
    largeFileBytes: DEFAULT_LARGE_FILE_BYTES,
    remotes: {
      github: defaultRemote(),
      gitlab: defaultRemote(),
      huggingface: defaultRemote(),
    },
    lastAllAt: null,
  };
}

function coerceRemote(raw: unknown): RemoteSettings {
  const base = defaultRemote();
  if (!raw || typeof raw !== "object") return base;
  const p = raw as Partial<RemoteSettings>;
  return {
    enabled: p.enabled === true,
    url: typeof p.url === "string" ? p.url : "",
    username: typeof p.username === "string" ? p.username : "",
    hasToken: p.hasToken === true,
    lastAt: typeof p.lastAt === "number" ? p.lastAt : null,
    lastStatus:
      p.lastStatus === "pushed" ||
      p.lastStatus === "up-to-date" ||
      p.lastStatus === "no-changes" ||
      p.lastStatus === "empty-vault" ||
      p.lastStatus === "failed"
        ? p.lastStatus
        : "never",
    lastReason: typeof p.lastReason === "string" ? (p.lastReason as RemoteRunReason) : null,
    lastMessage: typeof p.lastMessage === "string" ? p.lastMessage : null,
    lastCommit: typeof p.lastCommit === "string" ? p.lastCommit : null,
  };
}

function readInitial(): GitBackupSettings {
  const base = defaultSettings();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<GitBackupSettings>;
    const remotes = (parsed.remotes ?? {}) as Partial<Record<RemoteKind, unknown>>;
    return {
      gitPath: typeof parsed.gitPath === "string" ? parsed.gitPath : "",
      largeFileBytes:
        typeof parsed.largeFileBytes === "number" && parsed.largeFileBytes > 0
          ? parsed.largeFileBytes
          : DEFAULT_LARGE_FILE_BYTES,
      remotes: {
        github: coerceRemote(remotes.github),
        gitlab: coerceRemote(remotes.gitlab),
        huggingface: coerceRemote(remotes.huggingface),
      },
      lastAllAt: typeof parsed.lastAllAt === "number" ? parsed.lastAllAt : null,
    };
  } catch {
    /* corrupt / blocked storage → defaults; never block startup */
    return base;
  }
}

export const gitBackupSettings = new Store<GitBackupSettings>(readInitial());

export function saveGitBackupSettings(next: GitBackupSettings): void {
  gitBackupSettings.set(next);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage full / blocked — the in-memory value still drives this session */
  }
}

/** Patch one remote card and persist. */
export function updateRemote(kind: RemoteKind, patch: Partial<RemoteSettings>): void {
  const current = gitBackupSettings.get();
  saveGitBackupSettings({
    ...current,
    remotes: { ...current.remotes, [kind]: { ...current.remotes[kind], ...patch } },
  });
}

/* ------------------------------ URL parsing ------------------------------ */

export type ParseFailure =
  | "empty"
  | "bad-url"
  | "insecure-url"
  | "unsupported-host"
  | "not-dataset"
  | "bad-path";

export interface ParsedRepo {
  kind: RemoteKind;
  /** Host only, lower-case (`github.com`, `gitlab.example.com`, `huggingface.co`). */
  host: string;
  /** Path inside the host, no leading/trailing slash (`owner/repo`, `group/sub/repo`). */
  path: string;
  owner: string;
  name: string;
  /** HTTPS URL handed to `git push` (never carries credentials). */
  httpsUrl: string;
  /** REST endpoint that reports the repository's visibility. */
  apiUrl: string;
}

export type ParseResult = { ok: true; repo: ParsedRepo } | { ok: false; reason: ParseFailure };

const NAME_RE = /^[A-Za-z0-9._-]+$/;

function normalizePath(raw: string): string {
  return raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
}

interface SplitInput {
  host: string | null;
  path: string;
  error: ParseFailure | null;
}

/** Accept `https://host/path`, `git@host:path`, or a bare `path` (host defaults per kind). */
function splitRepoInput(input: string): SplitInput {
  const raw = input.trim();
  if (raw === "") return { host: null, path: "", error: "empty" };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    if (!/^https:\/\//i.test(raw)) return { host: null, path: "", error: "insecure-url" };
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { host: null, path: "", error: "bad-url" };
    }
    let path = url.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      /* keep the raw path; the name check below rejects garbage */
    }
    return { host: url.hostname.toLowerCase(), path: normalizePath(path), error: null };
  }
  const scp = /^[^@\s]+@([A-Za-z0-9.-]+):(.+)$/.exec(raw);
  if (scp) return { host: scp[1].toLowerCase(), path: normalizePath(scp[2]), error: null };
  return { host: null, path: normalizePath(raw), error: null };
}

/**
 * Parse what the user typed into everything the transport needs. Deliberately
 * strict: a wrong-but-plausible path is worse than an error, because the next
 * step pushes data somewhere.
 */
export function parseRemoteUrl(kind: RemoteKind, input: string): ParseResult {
  const split = splitRepoInput(input);
  if (split.error !== null) return { ok: false, reason: split.error };
  const segs = split.path.split("/").filter((s) => s !== "");

  if (kind === "github") {
    const host = split.host ?? "github.com";
    if (host !== "github.com" && host !== "www.github.com") {
      return { ok: false, reason: "unsupported-host" };
    }
    if (segs.length !== 2 || !segs.every((s) => NAME_RE.test(s))) {
      return { ok: false, reason: "bad-path" };
    }
    const [owner, name] = segs;
    return {
      ok: true,
      repo: {
        kind,
        host: "github.com",
        path: `${owner}/${name}`,
        owner,
        name,
        httpsUrl: `https://github.com/${owner}/${name}.git`,
        apiUrl: `https://api.github.com/repos/${owner}/${name}`,
      },
    };
  }

  if (kind === "gitlab") {
    const host = split.host ?? "gitlab.com";
    // GitLab allows nested subgroups: group/subgroup/project.
    if (segs.length < 2 || !segs.every((s) => NAME_RE.test(s))) {
      return { ok: false, reason: "bad-path" };
    }
    const path = segs.join("/");
    return {
      ok: true,
      repo: {
        kind,
        host,
        path,
        owner: segs.slice(0, -1).join("/"),
        name: segs[segs.length - 1],
        httpsUrl: `https://${host}/${path}.git`,
        // GitLab takes the URL-encoded full path as a single project id.
        apiUrl: `https://${host}/api/v4/projects/${encodeURIComponent(path)}`,
      },
    };
  }

  // Hugging Face: dataset repositories only (model repos are not backups).
  const host = split.host ?? "huggingface.co";
  if (host !== "huggingface.co" && host !== "www.huggingface.co" && host !== "hf.co") {
    return { ok: false, reason: "unsupported-host" };
  }
  if (segs[0] !== "datasets") return { ok: false, reason: "not-dataset" };
  if (segs.length !== 3 || !segs.slice(1).every((s) => NAME_RE.test(s))) {
    return { ok: false, reason: "bad-path" };
  }
  const [, owner, name] = segs;
  return {
    ok: true,
    repo: {
      kind,
      host: "huggingface.co",
      path: `datasets/${owner}/${name}`,
      owner,
      name,
      httpsUrl: `https://huggingface.co/datasets/${owner}/${name}`,
      apiUrl: `https://huggingface.co/api/datasets/${owner}/${name}`,
    },
  };
}

/* ------------------------------- auth header ----------------------------- */

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Minimal base64 (no dependency, works in node + browser). */
export function base64Encode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? "=" : B64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? "=" : B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/** Default git-over-HTTPS user name per host, used when only a token is given. */
export function defaultAuthUser(kind: RemoteKind): string {
  if (kind === "github") return "x-access-token";
  if (kind === "gitlab") return "oauth2";
  return "hf";
}

/**
 * HTTP `Authorization` value for a token. The token always travels in a header —
 * never inside the remote URL — so it can never end up in `.git/config` or in a
 * "which repository is this" log line.
 */
export function authHeaderValue(
  kind: RemoteKind,
  token: string,
  username = "",
): string {
  const user = username.trim() !== "" ? username.trim() : defaultAuthUser(kind);
  return `Basic ${base64Encode(new TextEncoder().encode(`${user}:${token}`))}`;
}

export function authHeaders(
  kind: RemoteKind,
  token: string,
  username = "",
): Record<string, string> {
  if (token === "") return {};
  return { Authorization: authHeaderValue(kind, token, username) };
}

/** Remove a secret (and its basic-auth form) from any text we echo back. */
export function redact(text: string, secrets: Array<string | null | undefined>): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    if (secret.length < 4) continue;
    out = out.split(secret).join("***");
    const encoded = base64Encode(new TextEncoder().encode(secret));
    out = out.split(encoded).join("***");
  }
  return out;
}

/* --------------------------- private-repo gate --------------------------- */

export type PrivacyReason =
  | "public"
  | "internal"
  | "not-found"
  | "unauthorized"
  | "forbidden"
  | "bad-response";

export type PrivacyVerdict = { ok: true } | { ok: false; reason: PrivacyReason; detail?: string };

/**
 * Decide whether a repository may receive backups, from the visibility endpoint
 * (`GET /repos/…`, `GET /projects/…`, `GET /api/datasets/…`). Only an explicit
 * "private" passes: a public repo, a GitLab "internal" repo, a missing repo and
 * every error path are refusals, because "assume private" is how data leaks.
 */
export function judgePrivacy(
  kind: RemoteKind,
  status: number,
  body: unknown,
): PrivacyVerdict {
  if (status === 401) return { ok: false, reason: "unauthorized" };
  if (status === 403) return { ok: false, reason: "forbidden" };
  if (status === 404) return { ok: false, reason: "not-found" };
  if (status !== 200) return { ok: false, reason: "bad-response", detail: `HTTP ${status}` };
  if (!body || typeof body !== "object") {
    return { ok: false, reason: "bad-response", detail: "response is not a JSON object" };
  }
  const record = body as Record<string, unknown>;
  if (kind === "gitlab") {
    const visibility = record.visibility;
    if (visibility === "private") return { ok: true };
    if (visibility === "internal") return { ok: false, reason: "internal" };
    return { ok: false, reason: "public", detail: String(visibility ?? "unknown") };
  }
  return record.private === true ? { ok: true } : { ok: false, reason: "public" };
}

/* --------------------------- fast-forward guard -------------------------- */

export type PushDecision = "push" | "up-to-date" | "remote-ahead" | "diverged";

export interface Ancestry {
  /** The remote branch exists at all (false for a brand-new repository). */
  remoteExists: boolean;
  /** Remote tip and local HEAD are the same commit. */
  sameCommit: boolean;
  /** Every remote commit is already contained in local HEAD → plain push is a FF. */
  remoteIsAncestorOfLocal: boolean;
  /** Local HEAD is contained in the remote → the remote is ahead of us. */
  localIsAncestorOfRemote: boolean;
}

/**
 * Never force. A push only happens when it fast-forwards the remote; when the
 * two histories merely overlap (diverged) or the remote is ahead, we stop.
 */
export function decidePush(a: Ancestry): PushDecision {
  if (!a.remoteExists) return "push";
  if (a.sameCommit) return "up-to-date";
  if (a.remoteIsAncestorOfLocal) return "push";
  if (a.localIsAncestorOfRemote) return "remote-ahead";
  return "diverged";
}

/** `git ls-remote <url> refs/heads/main` output → commit sha (or null). */
export function parseLsRemote(stdout: string, branch = BACKUP_BRANCH): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === `refs/heads/${branch}` && /^[0-9a-f]{7,40}$/i.test(parts[0])) {
      return parts[0];
    }
  }
  return null;
}

/* ------------------------------ orchestration ---------------------------- */

export interface GitProbe {
  found: boolean;
  path: string;
  version: string | null;
  error: string | null;
}

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LargeFile {
  path: string;
  size: number;
}

/**
 * The git process, as this module needs it. The Tauri adapter implements it on
 * the Rust side; tests substitute a fake. `prepare` must be called once before
 * `exec`/`scanLarge` (the implementation remembers git-dir + work-tree).
 */
export interface GitRunner {
  probe(gitPath: string): Promise<GitProbe>;
  prepare(kind: RemoteKind, workTree: string): Promise<void>;
  exec(args: string[], opts?: { authHeader?: string | null }): Promise<GitExecResult>;
  scanLarge(thresholdBytes: number): Promise<LargeFile[]>;
}

export interface RepoApi {
  getJson(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: unknown }>;
}

export type BackupStage = "prepare" | "check" | "commit" | "push";

export type RemoteRunStatus =
  | "pushed"
  | "up-to-date"
  | "no-changes"
  | "empty-vault"
  | "failed";

export type RemoteRunReason =
  | "git-missing"
  | "bad-url"
  | "insecure-url"
  | "unsupported-host"
  | "not-dataset"
  | "bad-path"
  | "empty"
  | "token-missing"
  | "token-denied"
  | "public"
  | "internal"
  | "not-found"
  | "unauthorized"
  | "forbidden"
  | "large-files"
  | "remote-ahead"
  | "diverged"
  | "git-failed"
  | "network"
  | "bad-response";

export interface RemoteRunResult {
  kind: RemoteKind;
  ok: boolean;
  status: RemoteRunStatus;
  commit: string | null;
  files: number;
  reason: RemoteRunReason | null;
  /** Redacted detail (git stderr tail / API note), safe to log and show. */
  message: string | null;
  largeFiles: LargeFile[];
  at: number;
}

export interface RemoteRunInput {
  kind: RemoteKind;
  url: string;
  username: string;
  token: string | null;
  gitPath: string;
  allowLargeFiles: boolean;
  largeFileBytes: number;
  now: number;
}

export interface RemoteRunDeps {
  git: GitRunner;
  api: RepoApi;
  workTree: string;
  onStage?: (stage: BackupStage) => void;
}

function failure(
  kind: RemoteKind,
  at: number,
  reason: RemoteRunReason,
  message: string | null = null,
  extra: Partial<RemoteRunResult> = {},
): RemoteRunResult {
  return {
    kind,
    ok: false,
    status: "failed",
    commit: null,
    files: 0,
    reason,
    message,
    largeFiles: [],
    at,
    ...extra,
  };
}

function tail(text: string, limit = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return `…${trimmed.slice(trimmed.length - limit)}`;
}

/**
 * Run one backup for one remote: parse → private check → snapshot commit →
 * fast-forward-checked push. Never throws; every outcome is a structured result
 * so the UI can show a readable per-remote line and the next remote still runs.
 */
export async function runRemoteBackup(
  input: RemoteRunInput,
  deps: RemoteRunDeps,
): Promise<RemoteRunResult> {
  const { kind, now } = input;
  const secrets = [input.token];

  deps.onStage?.("prepare");
  const probe = await deps.git.probe(input.gitPath);
  if (!probe.found) {
    return failure(kind, now, "git-missing", probe.error);
  }

  const parsed = parseRemoteUrl(kind, input.url);
  if (!parsed.ok) return failure(kind, now, parsed.reason);
  const repo = parsed.repo;

  if (input.token === null || input.token === "") {
    return failure(kind, now, "token-missing");
  }

  try {
    deps.onStage?.("check");
    const answer = await deps.api.getJson(
      repo.apiUrl,
      authHeaders(kind, input.token, input.username),
    );
    const verdict = judgePrivacy(kind, answer.status, answer.body);
    if (!verdict.ok) {
      return failure(kind, now, verdict.reason, verdict.detail ?? null);
    }

    await deps.git.prepare(kind, deps.workTree);

    if (input.largeFileBytes > 0) {
      const large = await deps.git.scanLarge(input.largeFileBytes);
      if (large.length > 0 && !input.allowLargeFiles) {
        return failure(kind, now, "large-files", null, { largeFiles: large });
      }
    }

    deps.onStage?.("commit");
    const added = await deps.git.exec(["add", "-A"]);
    if (added.code !== 0) {
      return failure(kind, now, "git-failed", redact(tail(added.stderr), secrets));
    }
    // `.obsidian` is force-added: the exclude file keeps dot-paths out (machine
    // state, plugin caches), but the app's own config tree is part of a backup.
    const configAdded = await deps.git.exec(["add", "-f", "--", ".obsidian"]);
    void configAdded; // absence of `.obsidian` is not an error

    const staged = await deps.git.exec(["diff", "--cached", "--quiet"]);
    // `git diff --cached --quiet` uses 0 (no staged diff) and 1 (staged diff);
    // any other code (e.g. 128 on a corrupt index) is a real git failure.
    if (staged.code !== 0 && staged.code !== 1) {
      return failure(kind, now, "git-failed", redact(tail(staged.stderr), secrets));
    }
    const hasChanges = staged.code === 1;
    const headProbe = await deps.git.exec(["rev-parse", "--verify", "--quiet", "HEAD"]);
    const hasHead = headProbe.code === 0;

    if (hasChanges) {
      const message = commitMessage(now);
      const committed = await deps.git.exec([
        "commit",
        "--no-verify",
        "--quiet",
        "-m",
        message,
      ]);
      if (committed.code !== 0) {
        return failure(kind, now, "git-failed", redact(tail(committed.stderr), secrets));
      }
    }

    if (!hasHead && !hasChanges) {
      const listed = await deps.git.exec(["ls-files", "--cached"]);
      if (listed.stdout.trim() === "") {
        return { ...failure(kind, now, "git-failed"), ok: true, status: "empty-vault", reason: null };
      }
    }

    const head = await deps.git.exec(["rev-parse", "HEAD"]);
    const localHead = head.stdout.trim();
    if (head.code !== 0 || localHead === "") {
      return failure(kind, now, "git-failed", redact(tail(head.stderr), secrets));
    }

    const fileList = await deps.git.exec(["ls-files"]);
    const files = fileList.stdout.split(/\r?\n/).filter((l) => l !== "").length;

    if (!hasChanges) {
      // Nothing new to commit — but an earlier run may have left an unpushed
      // commit behind (push failed). Fall through and let the push decide.
    }

    deps.onStage?.("push");
    const authHeader = authHeaderValue(kind, input.token, input.username);
    const remote = await deps.git.exec(
      ["ls-remote", repo.httpsUrl, `refs/heads/${BACKUP_BRANCH}`],
      { authHeader },
    );
    if (remote.code !== 0) {
      return failure(kind, now, "git-failed", redact(tail(remote.stderr), secrets));
    }
    const remoteHead = parseLsRemote(remote.stdout);

    let remoteIsAncestorOfLocal = false;
    let localIsAncestorOfRemote = false;
    if (remoteHead !== null && remoteHead !== localHead) {
      const fetched = await deps.git.exec(
        [
          "fetch",
          "--quiet",
          "--no-tags",
          repo.httpsUrl,
          `+refs/heads/${BACKUP_BRANCH}:refs/remotes/adkm-backup/${BACKUP_BRANCH}`,
        ],
        { authHeader },
      );
      if (fetched.code !== 0) {
        return failure(kind, now, "git-failed", redact(tail(fetched.stderr), secrets));
      }
      const back = await deps.git.exec([
        "merge-base",
        "--is-ancestor",
        remoteHead,
        "HEAD",
      ]);
      remoteIsAncestorOfLocal = back.code === 0;
      const forth = await deps.git.exec([
        "merge-base",
        "--is-ancestor",
        "HEAD",
        remoteHead,
      ]);
      localIsAncestorOfRemote = forth.code === 0;
    }

    const decision = decidePush({
      remoteExists: remoteHead !== null,
      sameCommit: remoteHead !== null && remoteHead === localHead,
      remoteIsAncestorOfLocal,
      localIsAncestorOfRemote,
    });

    if (decision === "up-to-date") {
      return {
        kind,
        ok: true,
        status: hasChanges ? "pushed" : "up-to-date",
        commit: localHead,
        files,
        reason: null,
        message: null,
        largeFiles: [],
        at: now,
      };
    }
    if (decision === "remote-ahead") {
      return failure(kind, now, "remote-ahead", `remote ${BACKUP_BRANCH} is ahead of this vault`);
    }
    if (decision === "diverged") {
      return failure(kind, now, "diverged", `histories diverged at ${remoteHead ?? "?"}`);
    }

    const pushed = await deps.git.exec(
      ["push", "--porcelain", repo.httpsUrl, `HEAD:refs/heads/${BACKUP_BRANCH}`],
      { authHeader },
    );
    if (pushed.code !== 0) {
      return failure(kind, now, "git-failed", redact(tail(pushed.stderr), secrets));
    }

    return {
      kind,
      ok: true,
      status: hasChanges ? "pushed" : "up-to-date",
      commit: localHead,
      files,
      reason: null,
      message: null,
      largeFiles: [],
      at: now,
    };
  } catch (err) {
    return failure(kind, now, "network", redact(errorText(err), secrets));
  }
}

function commitMessage(at: number): string {
  const iso = new Date(at).toISOString().replace(/\.\d+Z$/, "Z");
  return `ADKM backup ${iso}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* --------------------------------- checks -------------------------------- */

export type RemoteCheckResult =
  | { ok: true; repo: ParsedRepo; git: GitProbe }
  | { ok: false; reason: RemoteRunReason; detail: string | null; git: GitProbe };

/**
 * "Check connection": prove the URL parses, the token authenticates, and the
 * repository really is private. Does not touch the vault or create a commit.
 */
export async function checkRemote(
  input: Omit<RemoteRunInput, "allowLargeFiles" | "largeFileBytes">,
  deps: Pick<RemoteRunDeps, "git" | "api">,
): Promise<RemoteCheckResult> {
  const probe = await deps.git.probe(input.gitPath);
  if (!probe.found) {
    return { ok: false, reason: "git-missing", detail: probe.error, git: probe };
  }
  const parsed = parseRemoteUrl(input.kind, input.url);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, detail: null, git: probe };
  if (input.token === null || input.token === "") {
    return { ok: false, reason: "token-missing", detail: null, git: probe };
  }
  try {
    const answer = await deps.api.getJson(
      parsed.repo.apiUrl,
      authHeaders(input.kind, input.token, input.username),
    );
    const verdict = judgePrivacy(input.kind, answer.status, answer.body);
    if (!verdict.ok) {
      return { ok: false, reason: verdict.reason, detail: verdict.detail ?? null, git: probe };
    }
    return { ok: true, repo: parsed.repo, git: probe };
  } catch (err) {
    return {
      ok: false,
      reason: "network",
      detail: redact(errorText(err), [input.token]),
      git: probe,
    };
  }
}

/* ------------------------------- run-all -------------------------------- */

/**
 * "Back up all enabled": sequential (one repository at a time, in card order),
 * and a failure in one remote never stops the next — the earlier remote's
 * result is kept exactly as reported.
 */
export async function runAllEnabled(
  kinds: readonly RemoteKind[],
  run: (kind: RemoteKind) => Promise<RemoteRunResult>,
  now: number,
): Promise<RemoteRunResult[]> {
  const out: RemoteRunResult[] = [];
  for (const kind of kinds) {
    try {
      out.push(await run(kind));
    } catch (err) {
      out.push(failure(kind, now, "network", errorText(err)));
    }
  }
  return out;
}
