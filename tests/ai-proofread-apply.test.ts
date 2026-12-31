// @vitest-environment jsdom
/**
 * Issue #478 — AI proofread findings applied one by one: line-level diff
 * confirmation, pre-apply snapshot + single-splice write-back, auto rollback
 * on failure, and the `adkm.ai.applyRequireDiff` setting (default true).
 *
 * Contract pinned here:
 *  - the prompt asks for a verifiable structured `original`/`replacement` pair;
 *  - the parser refuses an edit whose claimed excerpt contradicts the note, whose
 *    `original` is not verbatim on the quoted line, spans lines, or is a no-op;
 *  - applying re-validates against the LIVE document, records a forced snapshot
 *    BEFORE writing, splices exactly `from..to`, and rolls back on write failure;
 *  - the AI layer still never touches a vault write API directly (DocumentManager
 *    owns the write; pinned separately in anti-pattern-guards).
 */
import { describe, expect, it, vi } from "vitest";
import { listSnapshots } from "@core/backup/snapshots";
import { DocumentManager } from "@core/documents";
import { EventBus } from "@core/events";
import {
  buildProofreadPrompt,
  parseProofreadReply,
  type ProofreadIssue,
} from "@core/llm/proofread";
import {
  applyProofreadIssues,
  planProofreadEdit,
  previewProofreadIssue,
} from "@core/llm/proofreadApply";
import { MemoryVaultAdapter, Vault } from "@core/vault";

const PATH = "Notes/Alpha.md";
const NOTE = [
  "# Alpha",
  "",
  "First paragraph, with a halfwidth comma, inside Chinese text.",
  "",
  "## Section",
  "",
  "正文,这里有半角逗号。",
  "另一行,也有半角逗号。",
].join("\n");

/** 0-based offset where line 7 ("正文,…") starts. */
const LINE7_START = NOTE.split("\n").slice(0, 6).join("\n").length + 1;

function replyWith(issues: unknown[]): string {
  return ["总评：有几处标点问题。", "", "```json", JSON.stringify({ summary: "标点", issues }), "```"].join("\n");
}

function parseIssues(issues: unknown[], content = NOTE): ProofreadIssue[] {
  return parseProofreadReply(replyWith(issues), { path: PATH, content }).issues;
}

function issueAt(over: Record<string, unknown> = {}): ProofreadIssue {
  return parseIssues([
    {
      line: 7,
      category: "punctuation",
      severity: "warning",
      message: "半角逗号",
      suggestion: "改成全角逗号",
      original: ",",
      replacement: "，",
      ...over,
    },
  ])[0];
}

async function makeEnv(seed: Record<string, string> = { [PATH]: NOTE }) {
  const events = new EventBus();
  const adapter = new MemoryVaultAdapter(seed);
  const vault = new Vault(adapter, events);
  await vault.load();
  const documents = new DocumentManager(vault, events);
  return { events, adapter, vault, documents };
}

describe("#478 prompt — asks for a verifiable structured edit", () => {
  it("requests single-line original/replacement (verbatim) in the zh prompt", () => {
    const system = buildProofreadPrompt({ path: PATH, content: NOTE, locale: "zh" }).messages[0].content;
    expect(system).toContain('"original"');
    expect(system).toContain('"replacement"');
    expect(system).toContain("逐字");
    expect(system).toContain("单行");
  });

  it("requests original/replacement in the en prompt too", () => {
    const system = buildProofreadPrompt({ path: PATH, content: NOTE, locale: "en" }).messages[0].content;
    expect(system).toContain('"original"');
    expect(system).toContain('"replacement"');
    expect(system).toMatch(/verbatim/i);
    expect(system).toMatch(/single line/i);
  });
});

describe("#478 parse — structured original/replacement is verified against the note", () => {
  it("accepts a verbatim pair on the quoted line and records the from..to span", () => {
    const issue = issueAt();
    expect(issue.edit).toEqual({ original: ",", replacement: "，" });
    expect(issue.editBlocked).toBeUndefined();
    expect(issue.from).toBe(LINE7_START + 2);
    expect(issue.to).toBe(LINE7_START + 3);
    expect(NOTE.slice(issue.from, issue.to)).toBe(",");
    expect(issue.excerpt).toBe("正文,这里有半角逗号。");
  });

  it("accepts an empty replacement (deletion) and an excerpt that is a verbatim prefix", () => {
    const deletion = issueAt({ original: "。", replacement: "", excerpt: "正文,这里有半角逗号" });
    expect(deletion.edit).toEqual({ original: "。", replacement: "" });
    expect(deletion.to - deletion.from).toBe(1);
    expect(NOTE.slice(deletion.from, deletion.to)).toBe("。");
  });

  it("accepts a matching claimed excerpt", () => {
    const issue = issueAt({ excerpt: "正文,这里有半角逗号。" });
    expect(issue.edit).toEqual({ original: ",", replacement: "，" });
    expect(issue.editBlocked).toBeUndefined();
  });

  it("refuses the edit when the claimed excerpt contradicts the note", () => {
    const issue = issueAt({ excerpt: "这不是笔记里的一句话" });
    expect(issue.edit).toBeUndefined();
    expect(issue.editBlocked).toBe("excerpt-mismatch");
    expect(issue.to).toBe(issue.from);
  });

  it("refuses the edit when original is not verbatim on the quoted line", () => {
    const missing = issueAt({ original: "根本不存在的片段" });
    expect(missing.edit).toBeUndefined();
    expect(missing.editBlocked).toBe("original-missing");
    // Present elsewhere in the note (line 8), but not on the quoted line 7.
    const otherLine = issueAt({ original: "另一行" });
    expect(otherLine.edit).toBeUndefined();
    expect(otherLine.editBlocked).toBe("original-missing");
  });

  it("refuses multi-line edits and no-op edits", () => {
    expect(issueAt({ replacement: "，\n更多" }).editBlocked).toBe("multiline");
    expect(issueAt({ original: "正文,\n这里" }).editBlocked).toBe("multiline");
    expect(issueAt({ original: "，", replacement: "，" }).editBlocked).toBe("identical");
  });

  it("marks legacy free-text suggestions as not applicable (no edit)", () => {
    const [legacy] = parseIssues([
      { line: 7, category: "punctuation", message: "半角逗号", suggestion: "改成「，」" },
    ]);
    expect(legacy.suggestion).toBe("改成「，」");
    expect(legacy.edit).toBeUndefined();
    expect(legacy.editBlocked).toBe("no-edit");
    expect(legacy.to).toBe(legacy.from);
  });

  it("marks an incomplete pair (only original, or only replacement) as not applicable", () => {
    expect(issueAt({ replacement: undefined }).editBlocked).toBe("no-edit");
    expect(issueAt({ original: undefined }).editBlocked).toBe("no-edit");
  });
});

describe("#478 plan/preview — live re-validation and line-level diff", () => {
  it("relocates the span by line + original after an earlier edit shifted offsets", () => {
    const issue = issueAt();
    // Same line count, longer line 1 → every offset below shifts, line 7 text is unchanged.
    const shifted = NOTE.replace("# Alpha", "# Alpha Beta Gamma");
    const plan = planProofreadEdit(shifted, issue);
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(shifted.slice(plan.edit.from, plan.edit.to)).toBe(",");
      expect(plan.edit.insert).toBe("，");
    }
  });

  it("refuses when the reviewed line no longer matches the recorded excerpt", () => {
    const issue = issueAt();
    const changed = NOTE.replace("正文,这里有半角逗号。", "正文已经改过了。");
    expect(planProofreadEdit(changed, issue)).toEqual({ ok: false, reason: "content-changed" });
  });

  it("refuses legacy findings and reports the parse-time block reason", () => {
    const [legacy] = parseIssues([
      { line: 7, category: "punctuation", message: "半角逗号", suggestion: "改成「，」" },
    ]);
    expect(planProofreadEdit(NOTE, legacy)).toEqual({ ok: false, reason: "no-edit" });
    const mismatched = issueAt({ excerpt: "不是原文" });
    expect(planProofreadEdit(NOTE, mismatched)).toEqual({ ok: false, reason: "excerpt-mismatch" });
  });

  it("previews the old line and the spliced new line", () => {
    expect(previewProofreadIssue(NOTE, issueAt())).toEqual({
      line: 7,
      oldLine: "正文,这里有半角逗号。",
      newLine: "正文，这里有半角逗号。",
    });
  });

  it("previews a blocked finding without inventing a new line", () => {
    const changed = NOTE.replace("正文,这里有半角逗号。", "改过了");
    expect(previewProofreadIssue(changed, issueAt())).toEqual({
      line: 7,
      oldLine: "改过了",
      newLine: null,
      reason: "content-changed",
    });
    const [legacy] = parseIssues([{ line: 7, category: "punctuation", message: "m", suggestion: "s" }]);
    expect(previewProofreadIssue(NOTE, legacy)).toEqual({
      line: 7,
      oldLine: "正文,这里有半角逗号。",
      newLine: null,
      reason: "no-edit",
    });
  });

  it("falls back to the reviewed excerpt when no live content is available", () => {
    expect(previewProofreadIssue(null, issueAt())).toEqual({
      line: 7,
      oldLine: "正文,这里有半角逗号。",
      newLine: "正文，这里有半角逗号。",
    });
  });
});

describe("#478 apply — snapshot before, single from..to splice, rollback on failure", () => {
  it("applies one finding as a single splice and snapshots the pre-apply content first", async () => {
    const env = await makeEnv();
    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 123_456 },
      PATH,
      [issueAt()],
    );
    expect(res.status).toBe("applied");
    expect(res.outcomes).toEqual([{ status: "applied" }]);
    expect(res.snapshotTs).toBe(123_456);

    const after = await env.vault.read(PATH);
    expect(after).toBe(NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。"));
    // Only the from..to span changed — the other halfwidth comma on line 8 is untouched.
    expect(after.split("\n")[7]).toBe("另一行,也有半角逗号。");
    expect(after.replace("正文，这里有半角逗号。", "正文,这里有半角逗号。")).toBe(NOTE);

    expect(await listSnapshots(env.vault, PATH)).toEqual([{ ts: 123_456, content: NOTE }]);
  });

  it("refuses to apply when the note changed after review (excerpt no longer matches)", async () => {
    const changed = NOTE.replace("正文,这里有半角逗号。", "正文已经改过了。");
    const env = await makeEnv({ [PATH]: changed });
    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 1 },
      PATH,
      [issueAt()],
    );
    expect(res.status).toBe("rejected");
    expect(res.outcomes).toEqual([{ status: "rejected", reason: "content-changed" }]);
    expect(res.snapshotTs).toBeUndefined();
    expect(await env.vault.read(PATH)).toBe(changed);
    expect(await listSnapshots(env.vault, PATH)).toEqual([]);
  });

  it("refuses legacy free-text findings (no structured edit) without touching the note", async () => {
    const [legacy] = parseIssues([
      { line: 7, category: "punctuation", message: "半角逗号", suggestion: "改成「，」" },
    ]);
    const env = await makeEnv();
    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 1 },
      PATH,
      [legacy],
    );
    expect(res.status).toBe("rejected");
    expect(res.outcomes).toEqual([{ status: "rejected", reason: "no-edit" }]);
    expect(res.snapshotTs).toBeUndefined();
    expect(await env.vault.read(PATH)).toBe(NOTE);
    expect(await listSnapshots(env.vault, PATH)).toEqual([]);
  });

  it("fails closed when the pre-apply snapshot cannot be recorded", async () => {
    const env = await makeEnv();
    const key = `snapshots/${encodeURIComponent(PATH)}.json`;
    await env.adapter.writeConfig(key, "{ not valid json");
    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 1 },
      PATH,
      [issueAt()],
    );
    expect(res.status).toBe("rejected");
    expect(res.outcomes).toEqual([{ status: "rejected", reason: "snapshot-failed" }]);
    expect(res.snapshotTs).toBeUndefined();
    expect(await env.vault.read(PATH)).toBe(NOTE);
  });

  it("auto-rolls back buffer and disk when the write fails (even after a partial write)", async () => {
    const env = await makeEnv();
    const originalWrite = env.adapter.writeFile.bind(env.adapter);
    let calls = 0;
    env.adapter.writeFile = async (path, content) => {
      calls++;
      if (calls === 1) {
        // worst case: the applied bytes landed, then the write reported failure
        await originalWrite(path, content);
        throw new Error("disk full");
      }
      await originalWrite(path, content);
    };
    const handle = await env.documents.acquire(PATH);

    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 99 },
      PATH,
      [issueAt()],
    );
    expect(res.status).toBe("rolled-back");
    // DocumentHandle.flush() reports failure through `dirty` (the original error
    // is logged there), so the rollback outcome carries the generic reason.
    expect(res.outcomes).toEqual([{ status: "rolled-back", error: "write failed" }]);
    expect(res.snapshotTs).toBe(99);
    expect(calls).toBe(2);
    // Buffer and on-disk bytes are back to the pre-apply content.
    expect(handle.getText()).toBe(NOTE);
    expect(handle.dirty).toBe(false);
    expect(await env.adapter.readFile(PATH)).toBe(NOTE);
    expect(await env.vault.read(PATH)).toBe(NOTE);
    // The rollback point is still recorded for manual recovery.
    expect(await listSnapshots(env.vault, PATH)).toEqual([{ ts: 99, content: NOTE }]);
    handle.release();
  });

  it("applies through an already-open document's live handle and keeps it open", async () => {
    const env = await makeEnv();
    const handle = await env.documents.acquire(PATH);
    // An unsaved local edit shifts every offset, but line 7's text is unchanged.
    handle.applyExternalEdits([{ from: 0, to: 7, insert: "# Alpha Beta" }]);
    expect(handle.dirty).toBe(true);

    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 5 },
      PATH,
      [issueAt()],
    );
    expect(res.status).toBe("applied");
    expect(env.documents.get(PATH)).toBe(handle);
    const expected = NOTE.replace("# Alpha", "# Alpha Beta").replace("正文,这里有半角逗号。", "正文，这里有半角逗号。");
    expect(handle.getText()).toBe(expected);
    expect(handle.dirty).toBe(false);
    expect(await env.vault.read(PATH)).toBe(expected);
    handle.release();
  });

  it("applies a later finding after an earlier apply shifted offsets on another line", async () => {
    const env = await makeEnv();
    const [first, second] = parseIssues([
      { line: 7, category: "punctuation", message: "a", original: "正文,这里", replacement: "正文，这里（已修）" },
      { line: 8, category: "punctuation", message: "b", original: "另一行,", replacement: "另一行，" },
    ]);
    const r1 = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 10 },
      PATH,
      [first],
    );
    expect(r1.outcomes).toEqual([{ status: "applied" }]);

    const r2 = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 20 },
      PATH,
      [second],
    );
    expect(r2.status).toBe("applied");
    expect(r2.outcomes).toEqual([{ status: "applied" }]);
    const after = await env.vault.read(PATH);
    expect(after.split("\n")[6]).toBe("正文，这里（已修）有半角逗号。");
    expect(after.split("\n")[7]).toBe("另一行，也有半角逗号。");
    expect(await listSnapshots(env.vault, PATH)).toEqual([
      { ts: 10, content: NOTE },
      { ts: 20, content: NOTE.replace("正文,这里有半角逗号。", "正文，这里（已修）有半角逗号。") },
    ]);
  });

  it("applies several findings in one batch under a single snapshot", async () => {
    const env = await makeEnv();
    const issues = parseIssues([
      { line: 7, category: "punctuation", message: "m1", original: ",", replacement: "，" },
      { line: 8, category: "punctuation", message: "m2", original: ",", replacement: "，" },
      { line: 1, category: "punctuation", message: "m3", original: "Alpha", replacement: "Alpha Beta" },
    ]);
    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 777 },
      PATH,
      issues,
    );
    expect(res.status).toBe("applied");
    expect(res.outcomes).toEqual([{ status: "applied" }, { status: "applied" }, { status: "applied" }]);
    expect(res.snapshotTs).toBe(777);
    const after = await env.vault.read(PATH);
    expect(after).toBe(
      NOTE.replace("# Alpha", "# Alpha Beta")
        .replace("正文,", "正文，")
        .replace("另一行,", "另一行，"),
    );
    expect(await listSnapshots(env.vault, PATH)).toEqual([{ ts: 777, content: NOTE }]);
  });

  it("rejects overlapping proposals, still applying the non-overlapping one", async () => {
    const env = await makeEnv();
    const issues = parseIssues([
      { line: 7, category: "punctuation", message: "a", original: "正文,这里", replacement: "正文，这里" },
      { line: 7, category: "punctuation", message: "b", original: ",这里有", replacement: "，这里有" },
    ]);
    const res = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 42 },
      PATH,
      issues,
    );
    expect(res.status).toBe("partial");
    expect(res.outcomes).toEqual([
      { status: "applied" },
      { status: "rejected", reason: "overlap" },
    ]);
    expect(await env.vault.read(PATH)).toBe(
      NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。"),
    );
  });

  it("rejects a second finding on the same line once the first was applied (line changed)", async () => {
    const env = await makeEnv();
    const [first, second] = parseIssues([
      { line: 7, category: "punctuation", message: "a", original: ",", replacement: "，" },
      { line: 7, category: "punctuation", message: "b", original: "半角", replacement: "全角" },
    ]);
    const r1 = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 1 },
      PATH,
      [first],
    );
    expect(r1.outcomes).toEqual([{ status: "applied" }]);
    const r2 = await applyProofreadIssues(
      { vault: env.vault, documents: env.documents, now: () => 2 },
      PATH,
      [second],
    );
    expect(r2.outcomes).toEqual([{ status: "rejected", reason: "content-changed" }]);
    expect(await env.vault.read(PATH)).toBe(
      NOTE.replace("正文,这里有半角逗号。", "正文，这里有半角逗号。"),
    );
  });
});

describe("#478 setting — adkm.ai.applyRequireDiff (default true)", () => {
  it("defaults to true when nothing is stored", async () => {
    localStorage.clear();
    vi.resetModules();
    const mod = await import("@core/llm/applySettings");
    expect(mod.APPLY_REQUIRE_DIFF_KEY).toBe("adkm.ai.applyRequireDiff");
    expect(mod.applyRequireDiff.get()).toBe(true);
  });

  it("reads false from localStorage and persists updates under the exact key", async () => {
    localStorage.clear();
    localStorage.setItem("adkm.ai.applyRequireDiff", "false");
    vi.resetModules();
    const mod = await import("@core/llm/applySettings");
    expect(mod.applyRequireDiff.get()).toBe(false);
    mod.setApplyRequireDiff(true);
    expect(mod.applyRequireDiff.get()).toBe(true);
    expect(localStorage.getItem("adkm.ai.applyRequireDiff")).toBe("true");
    mod.setApplyRequireDiff(false);
    expect(localStorage.getItem("adkm.ai.applyRequireDiff")).toBe("false");
  });
});
