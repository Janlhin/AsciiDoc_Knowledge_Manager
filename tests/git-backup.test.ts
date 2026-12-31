// @vitest-environment jsdom
/**
 * T-064 — remote repository backup (git transport).
 *
 * What these tests pin, with zero network and zero real git:
 *   - repository address parsing for all three remotes (GitLab subgroups,
 *     Hugging Face dataset paths, ssh/HTTPS/bare forms, refusals);
 *   - the auth header construction (token in a header, never in a URL);
 *   - the private-repository verdict for private / public / internal / 404 …
 *   - the fast-forward decision (never force, never overwrite);
 *   - the whole orchestration with injected git + HTTP fakes: success, public
 *     repo, large files, no changes, remote-ahead, divergence, missing git.
 */
import { describe, expect, it } from "vitest";
import {
  authHeaderValue,
  authHeaders,
  base64Encode,
  checkRemote,
  decidePush,
  judgePrivacy,
  parseLsRemote,
  parseRemoteUrl,
  redact,
  runAllEnabled,
  runRemoteBackup,
  type GitExecResult,
  type GitRunner,
  type RemoteKind,
  type RemoteRunInput,
  type RemoteRunResult,
  type RepoApi,
} from "@core/backup/gitBackup";

const TOKEN = "ghp_superSecretTokenValue123";

function code(err: string): GitExecResult {
  return { code: 1, stdout: "", stderr: err };
}

/* ------------------------------ URL parsing ------------------------------ */

describe("parseRemoteUrl", () => {
  it("accepts the three GitHub spellings and builds api + https urls", () => {
    for (const input of [
      "octocat/hello",
      "https://github.com/octocat/hello",
      "https://github.com/octocat/hello.git",
      "git@github.com:octocat/hello.git",
    ]) {
      const parsed = parseRemoteUrl("github", input);
      expect(parsed.ok, input).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.repo.path).toBe("octocat/hello");
      expect(parsed.repo.httpsUrl).toBe("https://github.com/octocat/hello.git");
      expect(parsed.repo.apiUrl).toBe("https://api.github.com/repos/octocat/hello");
    }
  });

  it("refuses a GitHub address that is not exactly owner/repo", () => {
    expect(parseRemoteUrl("github", "octocat")).toEqual({ ok: false, reason: "bad-path" });
    expect(parseRemoteUrl("github", "a/b/c")).toEqual({ ok: false, reason: "bad-path" });
    expect(parseRemoteUrl("github", "")).toEqual({ ok: false, reason: "empty" });
  });

  it("refuses a foreign host for GitHub and plain http for everyone", () => {
    expect(parseRemoteUrl("github", "https://gitlab.com/a/b")).toEqual({
      ok: false,
      reason: "unsupported-host",
    });
    expect(parseRemoteUrl("github", "http://github.com/a/b")).toEqual({
      ok: false,
      reason: "insecure-url",
    });
  });

  it("accepts GitLab nested subgroups and URL-encodes the project id", () => {
    const parsed = parseRemoteUrl("gitlab", "team/sub/project");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.repo.path).toBe("team/sub/project");
    expect(parsed.repo.httpsUrl).toBe("https://gitlab.com/team/sub/project.git");
    expect(parsed.repo.apiUrl).toBe(
      "https://gitlab.com/api/v4/projects/team%2Fsub%2Fproject",
    );
  });

  it("keeps a self-hosted GitLab host instead of assuming gitlab.com", () => {
    const parsed = parseRemoteUrl("gitlab", "https://gitlab.example.com/team/kb.git");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.repo.host).toBe("gitlab.example.com");
    expect(parsed.repo.apiUrl).toBe(
      "https://gitlab.example.com/api/v4/projects/team%2Fkb",
    );
  });

  it("only accepts Hugging Face DATASET repositories", () => {
    for (const input of [
      "datasets/me/kb",
      "https://huggingface.co/datasets/me/kb",
      "https://huggingface.co/datasets/me/kb/",
    ]) {
      const parsed = parseRemoteUrl("huggingface", input);
      expect(parsed.ok, input).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.repo.path).toBe("datasets/me/kb");
      expect(parsed.repo.httpsUrl).toBe("https://huggingface.co/datasets/me/kb");
      expect(parsed.repo.apiUrl).toBe("https://huggingface.co/api/datasets/me/kb");
    }
    expect(parseRemoteUrl("huggingface", "me/kb")).toEqual({ ok: false, reason: "not-dataset" });
    expect(parseRemoteUrl("huggingface", "https://huggingface.co/me/kb")).toEqual({
      ok: false,
      reason: "not-dataset",
    });
  });
});

/* ------------------------------ auth header ------------------------------ */

describe("auth headers", () => {
  it("base64-encodes user:token", () => {
    expect(base64Encode(new TextEncoder().encode("user:tok"))).toBe(btoa("user:tok"));
  });

  it("uses the documented default user per remote", () => {
    expect(authHeaderValue("github", "tok")).toBe(`Basic ${btoa("x-access-token:tok")}`);
    expect(authHeaderValue("gitlab", "tok")).toBe(`Basic ${btoa("oauth2:tok")}`);
    expect(authHeaderValue("huggingface", "tok")).toBe(`Basic ${btoa("hf:tok")}`);
    expect(authHeaderValue("huggingface", "tok", "jan")).toBe(`Basic ${btoa("jan:tok")}`);
  });

  it("returns no header without a token and never puts one in a URL", () => {
    expect(authHeaders("github", "")).toEqual({});
    const parsed = parseRemoteUrl("github", "octocat/hello");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.repo.httpsUrl).not.toContain(TOKEN);
  });
});

/* ----------------------------- privacy verdict --------------------------- */

describe("judgePrivacy", () => {
  it("accepts only an explicit private flag", () => {
    expect(judgePrivacy("github", 200, { private: true })).toEqual({ ok: true });
    expect(judgePrivacy("huggingface", 200, { private: true })).toEqual({ ok: true });
    expect(judgePrivacy("github", 200, { private: false })).toMatchObject({
      ok: false,
      reason: "public",
    });
    expect(judgePrivacy("github", 200, {})).toMatchObject({ ok: false, reason: "public" });
  });

  it("treats GitLab internal as not private enough", () => {
    expect(judgePrivacy("gitlab", 200, { visibility: "private" })).toEqual({ ok: true });
    expect(judgePrivacy("gitlab", 200, { visibility: "internal" })).toMatchObject({
      ok: false,
      reason: "internal",
    });
    expect(judgePrivacy("gitlab", 200, { visibility: "public" })).toMatchObject({
      ok: false,
      reason: "public",
    });
  });

  it("maps status codes to readable reasons", () => {
    expect(judgePrivacy("github", 404, null)).toMatchObject({ ok: false, reason: "not-found" });
    expect(judgePrivacy("github", 401, null)).toMatchObject({ ok: false, reason: "unauthorized" });
    expect(judgePrivacy("github", 403, null)).toMatchObject({ ok: false, reason: "forbidden" });
    expect(judgePrivacy("github", 500, null)).toMatchObject({ ok: false, reason: "bad-response" });
    expect(judgePrivacy("github", 200, "text")).toMatchObject({
      ok: false,
      reason: "bad-response",
    });
  });
});

/* --------------------------- fast-forward guard -------------------------- */

describe("fast-forward decision", () => {
  it("pushes a brand-new remote and stops when nothing changed", () => {
    expect(
      decidePush({
        remoteExists: false,
        sameCommit: false,
        remoteIsAncestorOfLocal: false,
        localIsAncestorOfRemote: false,
      }),
    ).toBe("push");
    expect(
      decidePush({
        remoteExists: true,
        sameCommit: true,
        remoteIsAncestorOfLocal: false,
        localIsAncestorOfRemote: false,
      }),
    ).toBe("up-to-date");
  });

  it("pushes when the remote is an ancestor, stops when it is ahead or diverged", () => {
    expect(
      decidePush({
        remoteExists: true,
        sameCommit: false,
        remoteIsAncestorOfLocal: true,
        localIsAncestorOfRemote: false,
      }),
    ).toBe("push");
    expect(
      decidePush({
        remoteExists: true,
        sameCommit: false,
        remoteIsAncestorOfLocal: false,
        localIsAncestorOfRemote: true,
      }),
    ).toBe("remote-ahead");
    expect(
      decidePush({
        remoteExists: true,
        sameCommit: false,
        remoteIsAncestorOfLocal: false,
        localIsAncestorOfRemote: false,
      }),
    ).toBe("diverged");
  });

  it("parses ls-remote output", () => {
    const sha = "a".repeat(40);
    expect(parseLsRemote(`${sha}\trefs/heads/main\n`)).toBe(sha);
    expect(parseLsRemote(`${sha}\trefs/heads/other\n`)).toBeNull();
    expect(parseLsRemote("")).toBeNull();
  });
});

describe("redact", () => {
  it("scrubs the token and its basic-auth encoding", () => {
    const header = base64Encode(new TextEncoder().encode(`x-access-token:${TOKEN}`));
    const text = `fatal: auth ${TOKEN} with ${header}`;
    const cleaned = redact(text, [TOKEN]);
    expect(cleaned).not.toContain(TOKEN);
    expect(cleaned).not.toContain(header);
  });
});

/* ------------------------------ orchestration ---------------------------- */

interface FakeOptions {
  gitFound?: boolean;
  large?: Array<{ path: string; size: number }>;
  hasChanges?: boolean;
  diffCode?: number;
  diffStderr?: string;
  hasHead?: boolean;
  files?: string[];
  localHead?: string;
  remoteHead?: string | null;
  remoteIsAncestorOfLocal?: boolean;
  localIsAncestorOfRemote?: boolean;
  pushFails?: boolean;
  pushStderr?: string;
}

class FakeGit implements GitRunner {
  prepared = false;
  events: Array<{ args: string[]; authHeader: string | null }> = [];

  constructor(private readonly options: FakeOptions = {}) {}

  async probe() {
    const found = this.options.gitFound !== false;
    return {
      found,
      path: found ? "git" : "",
      version: found ? "git version 2.56.1" : null,
      error: found ? null : "git was not found",
    };
  }

  async prepare(): Promise<void> {
    this.prepared = true;
  }

  async scanLarge() {
    return this.options.large ?? [];
  }

  async exec(args: string[], opts?: { authHeader?: string | null }): Promise<GitExecResult> {
    this.events.push({ args, authHeader: opts?.authHeader ?? null });
    const o = this.options;
    const [cmd, second] = args;
    switch (cmd) {
      case "add":
        return { code: 0, stdout: "", stderr: "" };
      case "diff":
        return {
          code: o.diffCode ?? (o.hasChanges === false ? 0 : 1),
          stdout: "",
          stderr: o.diffStderr ?? "",
        };
      case "rev-parse":
        if (second === "--verify") {
          return { code: o.hasHead === false ? 1 : 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: `${o.localHead ?? "b".repeat(40)}\n`, stderr: "" };
      case "commit":
        return { code: 0, stdout: "", stderr: "" };
      case "ls-files":
        return { code: 0, stdout: (o.files ?? ["a.adoc", "b.adoc"]).join("\n"), stderr: "" };
      case "ls-remote":
        return {
          code: 0,
          stdout: o.remoteHead === null || o.remoteHead === undefined ? "" : `${o.remoteHead}\trefs/heads/main\n`,
          stderr: "",
        };
      case "fetch":
        return { code: 0, stdout: "", stderr: "" };
      case "merge-base": {
        const [remoteSha, second2] = [args[2], args[3]];
        if (second2 === "HEAD") return { code: o.remoteIsAncestorOfLocal === true ? 0 : 1, stdout: "", stderr: "" };
        void remoteSha;
        return { code: o.localIsAncestorOfRemote === true ? 0 : 1, stdout: "", stderr: "" };
      }
      case "push":
        return o.pushFails === true
          ? code(o.pushStderr ?? "fatal: push rejected")
          : { code: 0, stdout: "done", stderr: "" };
      default:
        return { code: 0, stdout: "", stderr: "" };
    }
  }
}

function input(overrides: Partial<RemoteRunInput> = {}): RemoteRunInput {
  return {
    kind: "github" as RemoteKind,
    url: "octocat/hello",
    username: "",
    token: TOKEN,
    gitPath: "",
    allowLargeFiles: false,
    largeFileBytes: 100 * 1024 * 1024,
    now: 1_764_000_000_000,
    ...overrides,
  };
}

function api(status: number, body: unknown): RepoApi {
  return { getJson: async () => ({ status, body }) };
}

describe("runRemoteBackup", () => {
  it("commits and fast-forward pushes, with the token only in a header", async () => {
    const git = new FakeGit();
    const stages: string[] = [];
    const result = await runRemoteBackup(input(), {
      git,
      api: api(200, { private: true }),
      workTree: "C:\\vaults\\notes",
      onStage: (stage) => stages.push(stage),
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe("pushed");
    expect(result.files).toBe(2);
    expect(stages).toEqual(["prepare", "check", "commit", "push"]);

    const push = git.events.find((e) => e.args[0] === "push");
    expect(push).toBeDefined();
    expect(push?.args[1]).toBe("--porcelain");
    expect(push?.args[2]).toBe("https://github.com/octocat/hello.git");
    expect(push?.args[2]).not.toContain(TOKEN);
    expect(push?.authHeader).toBe(authHeaderValue("github", TOKEN));
  });

  it("refuses a public repository before touching a single byte", async () => {
    const git = new FakeGit();
    const result = await runRemoteBackup(input(), {
      git,
      api: api(200, { private: false }),
      workTree: "C:\\vaults\\notes",
    });
    expect(result).toMatchObject({ ok: false, status: "failed", reason: "public" });
    expect(git.prepared).toBe(false);
    expect(git.events.length).toBe(0);
  });

  it("stops on a missing token and on an unparseable address", async () => {
    const git = new FakeGit();
    expect(
      (await runRemoteBackup(input({ token: null }), {
        git,
        api: api(200, { private: true }),
        workTree: "C:/v",
      })).reason,
    ).toBe("token-missing");
    expect(
      (await runRemoteBackup(input({ url: "http://github.com/a/b" }), {
        git,
        api: api(200, { private: true }),
        workTree: "C:/v",
      })).reason,
    ).toBe("insecure-url");
  });

  it("reports large files instead of pushing, then proceeds when confirmed", async () => {
    const large = [{ path: "assets/big.pdf", size: 200 * 1024 * 1024 }];
    const blocked = await runRemoteBackup(input(), {
      git: new FakeGit({ large }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(blocked).toMatchObject({ ok: false, reason: "large-files" });
    expect(blocked.largeFiles).toEqual(large);

    const accepted = await runRemoteBackup(input({ allowLargeFiles: true }), {
      git: new FakeGit({ large }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(accepted.ok).toBe(true);
  });

  it("returns up-to-date when the remote already has this commit", async () => {
    const head = "c".repeat(40);
    const result = await runRemoteBackup(input(), {
      git: new FakeGit({ hasChanges: false, localHead: head, remoteHead: head }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(result).toMatchObject({ ok: true, status: "up-to-date", commit: head });
  });

  it("never overwrites a remote that is ahead or diverged", async () => {
    const ahead = await runRemoteBackup(input(), {
      git: new FakeGit({
        remoteHead: "d".repeat(40),
        localIsAncestorOfRemote: true,
      }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(ahead).toMatchObject({ ok: false, reason: "remote-ahead" });

    const diverged = await runRemoteBackup(input(), {
      git: new FakeGit({ remoteHead: "e".repeat(40) }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(diverged).toMatchObject({ ok: false, reason: "diverged" });
  });

  it("reports an empty vault explicitly", async () => {
    const result = await runRemoteBackup(input(), {
      git: new FakeGit({ hasChanges: false, hasHead: false, files: [] }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(result).toMatchObject({ ok: true, status: "empty-vault" });
  });

  it("fails with git-missing when no git executable exists", async () => {
    const result = await runRemoteBackup(input(), {
      git: new FakeGit({ gitFound: false }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(result).toMatchObject({ ok: false, reason: "git-missing" });
  });

  it("fails immediately on an abnormal diff --cached --quiet exit code", async () => {
    const stderr = `fatal: bad index file sha1 signature with ${TOKEN}`;
    const git = new FakeGit({ diffCode: 128, diffStderr: stderr });
    const result = await runRemoteBackup(input(), {
      git,
      api: api(200, { private: true }),
      workTree: "C:/v",
    });

    expect(result).toMatchObject({ ok: false, status: "failed", reason: "git-failed" });
    expect(result.message).toContain("bad index file sha1 signature");
    expect(result.message ?? "").not.toContain(TOKEN);
    const commands = git.events.map((e) => e.args[0]);
    expect(commands).not.toContain("commit");
    expect(commands).not.toContain("rev-parse");
    expect(commands).not.toContain("ls-remote");
    expect(commands).not.toContain("push");
  });

  it("scrubs the token out of a git error message", async () => {
    const result = await runRemoteBackup(input(), {
      git: new FakeGit({ pushFails: true, pushStderr: `fatal: bad credentials for ${TOKEN}` }),
      api: api(200, { private: true }),
      workTree: "C:/v",
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("git-failed");
    expect(result.message ?? "").not.toContain(TOKEN);
  });
});

describe("checkRemote", () => {
  it("passes only for a private repository the token can see", async () => {
    const deps = { git: new FakeGit(), api: api(200, { private: true }) };
    const ok = await checkRemote(input(), deps);
    expect(ok.ok).toBe(true);

    const pub = await checkRemote(input(), { git: new FakeGit(), api: api(200, { private: false }) });
    expect(pub).toMatchObject({ ok: false, reason: "public" });
  });

  it("reports a GitLab internal project and a missing git", async () => {
    const internal = await checkRemote(input({ kind: "gitlab", url: "team/repo" }), {
      git: new FakeGit(),
      api: api(200, { visibility: "internal" }),
    });
    expect(internal).toMatchObject({ ok: false, reason: "internal" });

    const noGit = await checkRemote(input(), {
      git: new FakeGit({ gitFound: false }),
      api: api(200, { private: true }),
    });
    expect(noGit).toMatchObject({ ok: false, reason: "git-missing" });
  });
});

describe("runAllEnabled", () => {
  it("keeps going after one remote fails", async () => {
    const order: RemoteKind[] = ["github", "gitlab", "huggingface"];
    const results: RemoteRunResult[] = await runAllEnabled(
      order,
      async (kind) => {
        if (kind === "gitlab") throw new Error("boom");
        return {
          kind,
          ok: true,
          status: "pushed",
          commit: "f".repeat(40),
          files: 1,
          reason: null,
          message: null,
          largeFiles: [],
          at: 1,
        };
      },
      1,
    );
    expect(results.map((r) => r.kind)).toEqual(["github", "gitlab", "huggingface"]);
    expect(results[0].ok).toBe(true);
    expect(results[1]).toMatchObject({ ok: false, reason: "network", message: "boom" });
    expect(results[2].ok).toBe(true);
  });
});
