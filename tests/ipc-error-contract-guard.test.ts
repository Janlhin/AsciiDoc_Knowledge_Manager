import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** #466: the Rust IPC prefix guard must inspect real error constructions,
 * not raw concatenated source where comments / logs / test strings count. */
const contractTest = readFileSync(
  new URL("../src-tauri/tests/ipc_contract.rs", import.meta.url),
  "utf8",
);
const doc = readFileSync(
  new URL("../docs/IPC-ERROR-CONTRACT.adoc", import.meta.url),
  "utf8",
);

const PREFIXES = [
  "no vault is open",
  "vault state poisoned",
  "security state",
  "read security state",
  "write security state",
  "app data dir",
  "mkdir app data",
  "not found",
  "permission denied",
  "already exists",
  "invalid input",
  "invalid UTF-8",
  "vault folder not found or not accessible",
  "vault is not in the trusted vault list",
  "cannot delete the vault root",
  "cannot trash the vault root",
  "export destination already exists",
];

describe("IPC error prefix contract guard (#466)", () => {
  it("pins every documented load-bearing prefix", () => {
    for (const prefix of PREFIXES) {
      expect(doc, `docs/IPC-ERROR-CONTRACT.adoc: ${prefix}`).toContain(prefix);
      expect(contractTest, `ipc_contract.rs: ${prefix}`).toContain(`"${prefix}"`);
    }
  });

  it("checks extracted error literals rather than concatenated source", () => {
    expect(contractTest).toContain("fn error_literals(");
    expect(contractTest).toContain("backend.extend(error_literals(&src));");
    expect(contractTest).not.toMatch(/backend\.push_str\(&std::fs::read_to_string/);
    for (const anchor of ['"Err("', '"map_err("', '"const ERR_"']) {
      expect(contractTest, `error anchor ${anchor}`).toContain(anchor);
    }
  });

  it("excludes comments, logging macros and cfg(test) blocks", () => {
    for (const helper of [
      "fn blank_comments(",
      "fn blank_logging_macros(",
      "fn blank_cfg_test(",
      "fn error_literals_ignore_comments_logs_and_tests()",
      "fn error_literals_collect_real_error_constructions()",
    ]) {
      expect(contractTest, helper).toContain(helper);
    }
  });
});
