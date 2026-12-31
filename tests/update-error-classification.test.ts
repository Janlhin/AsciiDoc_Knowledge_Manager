/**
 * Issue #375 — update error classification and release-build flag.
 *
 * The updater plugin rejects with raw reqwest / minisign messages. The UI must
 * receive a semantic category, never a URL or English exception string.
 */
import { describe, expect, it } from "vitest";
import { classifyUpdateError, isReleaseBuild } from "@core/update";

const ENDPOINT =
  "https://github.com/Janlhin/AsciiDoc_Knowledge_Manager/releases/latest/download/latest.json";

describe("update build flag (issue #375)", () => {
  it("defaults to an unsigned local build (no release channel)", () => {
    expect(isReleaseBuild()).toBe(false);
  });
});

describe("classifyUpdateError (issue #375)", () => {
  it("classifies the reported reqwest error as no-channel on an unsigned local build", () => {
    const err = new Error(`error sending request for url (${ENDPOINT})`);
    expect(classifyUpdateError(err, false)).toEqual({ kind: "no-channel", retryable: false });
  });

  it("classifies HTTP 404 / no release / missing latest.json as no-channel", () => {
    const cases = [
      `HTTP status client error (404 Not Found) for url (${ENDPOINT})`,
      "404 Not Found",
      "no release found for this repository",
      "failed to fetch the update manifest: release not found",
    ];
    for (const message of cases) {
      expect(classifyUpdateError(new Error(message), true).kind, message).toBe("no-channel");
    }
    expect(classifyUpdateError(new Error("404 Not Found"), true).retryable).toBe(false);
  });

  it("classifies unreachable network / TLS / DNS errors as retryable network errors", () => {
    const cases = [
      `error sending request for url (${ENDPOINT})`,
      `error sending request for url (${ENDPOINT}): client error (Connect): TLS handshake failed`,
      "dns error: failed to lookup address information",
      "connection timed out",
      "HTTP status server error (503 Service Unavailable)",
    ];
    for (const message of cases) {
      expect(classifyUpdateError(new Error(message), true).kind, message).toBe("network");
    }
    expect(classifyUpdateError(new Error("connection timed out"), true).retryable).toBe(true);
  });

  it("classifies signature / manifest verification failures as security errors", () => {
    const cases = [
      "invalid signature: minisign verification failed",
      "failed to verify update signature: public key mismatch",
      "failed to parse the update manifest: unexpected token",
      "update archive checksum mismatch",
    ];
    for (const message of cases) {
      expect(classifyUpdateError(new Error(message), true).kind, message).toBe("security");
    }
    expect(classifyUpdateError(new Error("invalid signature"), true).retryable).toBe(false);
  });

  it("never leaks raw text in its result and stays safe for non-Error rejections", () => {
    const result = classifyUpdateError(`weird raw failure at ${ENDPOINT}`, true);
    expect(result.kind).toBe("unknown");
    expect(result.retryable).toBe(true);
    expect(JSON.stringify(result)).not.toContain("github.com");
    expect(classifyUpdateError(undefined, false).kind).toBe("no-channel");
  });
});
