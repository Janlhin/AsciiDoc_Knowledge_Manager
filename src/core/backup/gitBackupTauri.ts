/**
 * T-064 — desktop adapters for the remote-backup channel.
 *
 * Everything here is "wire a real thing to the injectable seams in
 * `gitBackup.ts`": the OS `git` process (Rust `git_backup_*` commands), the
 * HTTP transport that answers "is this repository private?", and nothing else.
 * Kept out of `gitBackup.ts` so its unit tests never touch Tauri.
 */
import { base64ToBytes, httpRequest } from "../net";
import type { GitExecResult, GitProbe, GitRunner, RepoApi, RemoteKind } from "./gitBackup";

/** A prepared repository, as reported by `git_backup_prepare`. */
interface PreparedRepo {
  gitDir: string;
  workTree: string;
}

async function invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke: call } = await import("@tauri-apps/api/core");
  return call<T>(cmd, args);
}

/** `getJson` over the existing CORS-free `http_request` command. */
export function tauriRepoApi(): RepoApi {
  return {
    getJson: async (url, headers) => {
      const res = await httpRequest({
        url,
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "ADKM-backup",
          ...headers,
        },
      });
      let body: unknown = null;
      if (res.bodyBase64 !== "") {
        try {
          body = JSON.parse(new TextDecoder().decode(base64ToBytes(res.bodyBase64)));
        } catch {
          body = null; // non-JSON body → the privacy judge reports bad-response
        }
      }
      return { status: res.status, body };
    },
  };
}

/**
 * Git on the host, restricted by the Rust side to repositories under
 * `<app data>/repos` and to an allow-listed argv. A push of a large vault can
 * take minutes, so the process timeout is generous (it is a hard stop, not a
 * speed target).
 */
export function tauriGitRunner(gitPath: string): GitRunner {
  const git = gitPath.trim() === "" ? null : gitPath.trim();
  let prepared: PreparedRepo | null = null;

  return {
    probe: (path) => {
      const wanted = path.trim() === "" ? git : path.trim();
      return invoke<GitProbe>("git_backup_probe", { gitPath: wanted });
    },
    prepare: async (kind: RemoteKind, workTree: string) => {
      prepared = await invoke<PreparedRepo>("git_backup_prepare", {
        remoteId: kind,
        workTree,
      });
    },
    exec: async (args, opts): Promise<GitExecResult> => {
      const repo = prepared;
      if (repo === null) throw new Error("git_backup_exec: repository is not prepared");
      return invoke<GitExecResult>("git_backup_exec", {
        gitPath: git,
        gitDir: repo.gitDir,
        workTree: repo.workTree,
        args,
        authHeader: opts?.authHeader ?? null,
        timeoutSecs: 600,
      });
    },
    scanLarge: async (thresholdBytes) => {
      const repo = prepared;
      if (repo === null) throw new Error("git_backup_scan_large: repository is not prepared");
      return invoke<Array<{ path: string; size: number }>>("git_backup_scan_large", {
        workTree: repo.workTree,
        thresholdBytes,
      });
    },
  };
}
