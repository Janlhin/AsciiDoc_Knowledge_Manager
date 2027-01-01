// @vitest-environment jsdom
/**
 * Issue #402 — differential backup chain (full baseline + incremental archives).
 *
 * What these tests pin:
 *  - chain build: first run is a full baseline, later runs archive only
 *    added/modified documents plus a delete list in the embedded manifest;
 *  - the `geode.backupIncremental` setting is off by default and drives runs;
 *  - a broken chain (missing baseline / missing previous archive) falls back
 *    to a fresh full baseline and reports `warning: "chain-broken"`;
 *  - prune protects a baseline together with its following increments and only
 *    ever removes whole chains, oldest first;
 *  - restore replay resolves a chain, overlays increments, applies deletions,
 *    and degrades to standalone replay with a broken-chain reason.
 */
import JSZip from "jszip";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupIO, RestoreIO } from "@core/backup";
import type { BackupManifest } from "@core/backup/backupManifest";
import type { Vault } from "@core/vault";

type BackupModule = typeof import("@core/backup");

const VAULT = "C:\\Vaults\\Notes";
const CONFIG: Record<string, string> = { "app.json": "{}" };

function makeVault(
  docs: Record<string, string>,
  mtimes: Record<string, number> = {},
  config: Record<string, string> = CONFIG,
): Vault {
  const files = () =>
    Object.keys(docs).map((path) => ({
      kind: "file" as const,
      path,
      name: path.split("/").pop() ?? path,
      basename: (path.split("/").pop() ?? path).replace(/\.[^.]+$/, ""),
      extension: (path.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase(),
      mtime: mtimes[path] ?? 1000,
      size: new TextEncoder().encode(docs[path] ?? "").length,
    }));
  const dirs = new Set<string>();
  for (const key of Object.keys(config)) {
    const segs = key.split("/");
    for (let i = 1; i < segs.length; i += 1) dirs.add(segs.slice(0, i).join("/"));
  }
  const vault = {
    getFiles: () => files(),
    read: async (p: string) => docs[p] ?? "",
    readBinary: async (p: string) => new TextEncoder().encode(docs[p] ?? ""),
    getVaultPath: () => VAULT,
    adapter: {
      listConfigDir: async (rel: string) => {
        const prefix = rel === "" ? "" : `${rel}/`;
        const seen = new Map<string, boolean>();
        for (const key of [...Object.keys(config), ...dirs]) {
          if (!key.startsWith(prefix)) continue;
          const rest = key.slice(prefix.length);
          if (rest === "") continue;
          const head = rest.split("/")[0]!;
          seen.set(head, seen.get(head) === true || dirs.has(`${prefix}${head}`) || rest.includes("/"));
        }
        return [...seen].map(([name, isDir]) => ({ name, isDir }));
      },
      readConfig: async (rel: string) => config[rel] ?? null,
    },
  };
  return vault as unknown as Vault;
}

/** In-memory backup folder: the listing and the bytes are the same map, so
 *  deleting a file really removes it from the folder. */
function makeFolder(seed: Record<string, string> = {}) {
  const files = new Map<string, Uint8Array>();
  for (const [name, text] of Object.entries(seed)) files.set(name, new TextEncoder().encode(text));
  const io: BackupIO = {
    writeBinary: vi.fn(async (_token: string, name: string, bytes: Uint8Array) => {
      files.set(name, bytes);
    }),
    listBackups: vi.fn(async () => [...files.keys()]),
    deleteBackup: vi.fn(async (_token: string, name: string) => {
      files.delete(name);
    }),
  };
  return { io, files };
}

function makeRestoreIO() {
  const written = new Map<string, Uint8Array>();
  const io: RestoreIO = {
    probe: vi.fn(async (_session: string, relPaths: string[]) => ({
      conflicts: [],
      conflictCount: 0,
      newCount: relPaths.length,
    })),
    confirm: vi.fn(async () => true),
    writeRestoredFile: vi.fn(async (_session: string, relPath: string, bytes: Uint8Array) => {
      written.set(relPath, bytes);
      return "written" as const;
    }),
    finish: vi.fn(async () => ({ written: written.size, skipped: 0 })),
  };
  return { io, written };
}

async function loadBackup(): Promise<BackupModule> {
  vi.resetModules();
  return import("@core/backup");
}

async function zipEntries(bytes: Uint8Array): Promise<Record<string, string>> {
  const zip = await JSZip.loadAsync(bytes);
  const out: Record<string, string> = {};
  for (const name of Object.keys(zip.files).sort()) {
    if (zip.files[name]!.dir) continue;
    out[name] = await zip.file(name)!.async("string");
  }
  return out;
}

async function openMembers(mod: BackupModule, files: Map<string, Uint8Array>, names: string[]) {
  const members = [];
  for (const name of names) {
    const opened = await mod.openRestoreArchive(files.get(name)!, {});
    members.push({
      name,
      relPaths: opened.relPaths,
      readEntry: opened.readEntry,
      manifest: await mod.readArchiveManifest(opened),
    });
  }
  return members;
}

function chainNames(files: Map<string, Uint8Array>): string[] {
  return [...files.keys()].filter((n) => /\.(zip|adkmenc)$/.test(n)).sort();
}

function sidecarOf(name: string): string {
  return name.replace(/\.(zip|adkmenc)$/, ".manifest.json");
}

function show(value: unknown): string {
  return new TextDecoder().decode(value as Uint8Array);
}

const T0 = new Date(2026, 10, 20, 10, 0, 0).getTime();

const OPTS = { dir: "D:\\bk", dirToken: "tok", keep: 20 };

beforeEach(() => {
  localStorage.clear();
});

describe("incremental setting geode.backupIncremental", () => {
  it("defaults to false and persists as an explicit localStorage key", async () => {
    let mod = await loadBackup();
    expect(mod.backupIncremental.get()).toBe(false);
    expect(localStorage.getItem("geode.backupIncremental")).toBeNull();

    mod.saveBackupIncremental(true);
    expect(mod.backupIncremental.get()).toBe(true);
    expect(localStorage.getItem("geode.backupIncremental")).toBe("true");

    mod = await loadBackup();
    expect(mod.backupIncremental.get()).toBe(true);
  });

  it("only builds a chain when the setting is on", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "a.adoc": "= A v1\n" };
    const vault = makeVault(docs);
    const { io, files } = makeFolder();

    const first = await mod.runBackup(vault, io, { ...OPTS, now: T0 });
    expect(first.ok).toBe(true);
    expect(first.ok && first.incremental).toBe(false);

    docs["a.adoc"] = "= A v2\n";
    const second = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 1000 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.incremental).toBe(false);
    expect(second.name).not.toMatch(/-inc\.zip$/);
    expect(Object.keys(await zipEntries(files.get(second.name)!)).sort()).toEqual([
      ".obsidian/app.json",
      "a.adoc",
    ]);

    mod.saveBackupIncremental(true);
    const third = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 2000 });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.incremental).toBe(true);
    expect(third.name).toMatch(/-inc\.zip$/);
  });
});

describe("chain build", () => {
  it("writes a full baseline first, then only added/modified files plus a delete list", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = {
      "a.adoc": "= A v1\n",
      "b.md": "beta\n",
      "img/pic.png": "png1",
    };
    const mtimes: Record<string, number> = { "a.adoc": 1000, "b.md": 1000, "img/pic.png": 1000 };
    const vault = makeVault(docs, mtimes);
    const { io, files } = makeFolder();

    // Run 1 — baseline.
    const r1 = await mod.runBackup(vault, io, { ...OPTS, now: T0, incremental: true });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.incremental).toBe(false);
    expect(r1.warning).toBeUndefined();
    expect(r1.name).toMatch(/^adkm-backup-\d{8}-\d{6}-[0-9a-f-]+\.zip$/);
    expect(r1.documents).toBe(3);
    const baseEntries = await zipEntries(files.get(r1.name)!);
    expect(Object.keys(baseEntries).sort()).toEqual([
      ".obsidian/app.json",
      "a.adoc",
      "b.md",
      "img/pic.png",
    ]);
    const baseManifest = JSON.parse(show(files.get(sidecarOf(r1.name))!)) as BackupManifest;
    expect(baseManifest.kind).toBe("full");
    expect(baseManifest.previous).toBeNull();
    expect(baseManifest.baseline).toBe(r1.name);
    expect(baseManifest.deleted).toEqual([]);
    expect(Object.keys(baseManifest.files).sort()).toEqual(["a.adoc", "b.md", "img/pic.png"]);

    // Run 2 — modify a.adoc, add c.md, delete b.md; img/pic.png stays untouched.
    docs["a.adoc"] = "= A v2\n";
    mtimes["a.adoc"] = 2000;
    delete docs["b.md"];
    docs["c.md"] = "gamma\n";
    const r2 = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 1000, incremental: true });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.incremental).toBe(true);
    expect(r2.name).toMatch(/-inc\.zip$/);
    expect(r2.documents).toBe(2);
    const incEntries = await zipEntries(files.get(r2.name)!);
    expect(Object.keys(incEntries).sort()).toEqual([
      ".obsidian/app.json",
      "a.adoc",
      "adkm-manifest.json",
      "c.md",
    ]);
    expect(incEntries["a.adoc"]).toBe("= A v2\n");
    const incManifest = JSON.parse(incEntries["adkm-manifest.json"]!) as BackupManifest;
    expect(incManifest.kind).toBe("incremental");
    expect(incManifest.previous).toBe(r1.name);
    expect(incManifest.baseline).toBe(r1.name);
    expect(incManifest.deleted).toEqual(["b.md"]);
    // The manifest keeps tracking the complete vault state for the next diff.
    expect(Object.keys(incManifest.files).sort()).toEqual(["a.adoc", "c.md", "img/pic.png"]);
    expect(JSON.parse(show(files.get(sidecarOf(r2.name))!))).toEqual(incManifest);

    // Run 3 — modify c.md and delete the binary.
    docs["c.md"] = "gamma2\n";
    delete docs["img/pic.png"];
    const r3 = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 2000, incremental: true });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.incremental).toBe(true);
    const inc2 = JSON.parse((await zipEntries(files.get(r3.name)!))["adkm-manifest.json"]!) as BackupManifest;
    expect(inc2.previous).toBe(r2.name);
    expect(inc2.baseline).toBe(r1.name);
    expect(inc2.deleted).toEqual(["img/pic.png"]);
    expect(Object.keys(inc2.files).sort()).toEqual(["a.adoc", "c.md"]);
  });

  it("writes a full self-contained archive when incremental is switched off", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "a.adoc": "= A v1\n", "b.md": "beta\n" };
    const vault = makeVault(docs);
    const { io, files } = makeFolder();
    await mod.runBackup(vault, io, { ...OPTS, now: T0, incremental: true });

    docs["a.adoc"] = "= A v2\n";
    const r = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 1000, incremental: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.incremental).toBe(false);
    expect(r.name).not.toMatch(/-inc\.zip$/);
    const entries = await zipEntries(files.get(r.name)!);
    expect(Object.keys(entries).sort()).toEqual([".obsidian/app.json", "a.adoc", "b.md"]);
    const manifest = JSON.parse(show(files.get(sidecarOf(r.name))!)) as BackupManifest;
    expect(manifest.kind).toBe("full");
  });

  it("keeps unchanged documents out of the archive even when they are large", async () => {
    const mod = await loadBackup();
    const big = "x".repeat(200_000);
    const docs: Record<string, string> = { "scan.txt": big, "note.md": "one" };
    const vault = makeVault(docs);
    const readBinary = vi.spyOn(vault, "readBinary");
    const { io, files } = makeFolder();
    await mod.runBackup(vault, io, { ...OPTS, now: T0, incremental: true });
    const baselineBytes = files.get(chainNames(files)[0]!)!.length;

    docs["note.md"] = "two";
    readBinary.mockClear();
    const r2 = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 1000, incremental: true });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(readBinary).not.toHaveBeenCalledWith("scan.txt");
    expect(files.get(r2.name)!.length).toBeLessThan(baselineBytes / 2);
  });
});

describe("broken chain fallback on build", () => {
  async function buildTwoRunChain(mod: BackupModule, docs: Record<string, string>, mtimes: Record<string, number>) {
    const vault = makeVault(docs, mtimes);
    const folder = makeFolder();
    const r1 = await mod.runBackup(vault, folder.io, { ...OPTS, now: T0, incremental: true });
    docs["a.adoc"] = "= A v2\n";
    const r2 = await mod.runBackup(vault, folder.io, { ...OPTS, now: T0 + 1000, incremental: true });
    expect(r1.ok && r1.incremental === false).toBe(true);
    expect(r2.ok && r2.incremental === true).toBe(true);
    return { vault, folder, r1: r1 as Extract<typeof r1, { ok: true }>, r2: r2 as Extract<typeof r2, { ok: true }> };
  }

  it("falls back to a full baseline (with a warning) when the baseline archive is gone", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "a.adoc": "= A v1\n", "b.md": "beta\n" };
    const mtimes: Record<string, number> = { "a.adoc": 1000, "b.md": 1000 };
    const { vault, folder, r1 } = await buildTwoRunChain(mod, docs, mtimes);
    folder.files.delete(r1.name);
    folder.files.delete(sidecarOf(r1.name));

    docs["b.md"] = "beta2\n";
    const r3 = await mod.runBackup(vault, folder.io, { ...OPTS, now: T0 + 2000, incremental: true });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.incremental).toBe(false);
    expect(r3.warning).toBe("chain-broken");
    expect(r3.name).not.toMatch(/-inc\.zip$/);
    expect(Object.keys(await zipEntries(folder.files.get(r3.name)!)).sort()).toEqual([
      ".obsidian/app.json",
      "a.adoc",
      "b.md",
    ]);
    const manifest = JSON.parse(show(folder.files.get(sidecarOf(r3.name))!)) as BackupManifest;
    expect(manifest.kind).toBe("full");
    expect(manifest.previous).toBeNull();
    expect(manifest.baseline).toBe(r3.name);
  });

  it("falls back when the newest chain archive or its sidecar is missing", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "a.adoc": "= A v1\n", "b.md": "beta\n" };
    const mtimes: Record<string, number> = { "a.adoc": 1000, "b.md": 1000 };
    const { vault, folder, r2 } = await buildTwoRunChain(mod, docs, mtimes);
    folder.files.delete(sidecarOf(r2.name));

    const r3 = await mod.runBackup(vault, folder.io, { ...OPTS, now: T0 + 2000, incremental: true });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.incremental).toBe(false);
    expect(r3.warning).toBe("chain-broken");
  });

  it("falls back when the previous archive itself was removed", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "a.adoc": "= A v1\n", "b.md": "beta\n" };
    const mtimes: Record<string, number> = { "a.adoc": 1000, "b.md": 1000 };
    const { vault, folder, r2 } = await buildTwoRunChain(mod, docs, mtimes);
    folder.files.delete(r2.name);
    folder.files.delete(sidecarOf(r2.name));

    const r3 = await mod.runBackup(vault, folder.io, { ...OPTS, now: T0 + 2000, incremental: true });
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.incremental).toBe(false);
    expect(r3.warning).toBe("chain-broken");
  });

  it("starts a clean baseline without warning when there is no previous run", async () => {
    const mod = await loadBackup();
    const vault = makeVault({ "a.adoc": "= A\n" });
    const { io } = makeFolder();
    const r = await mod.runBackup(vault, io, { ...OPTS, now: T0, incremental: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.incremental).toBe(false);
    expect(r.warning).toBeUndefined();
  });
});

describe("chain-aware prune", () => {
  const A = "adkm-backup-20261101-000000-aaaa.zip";
  const A1 = "adkm-backup-20261102-000000-bbbb-inc.zip";
  const A2 = "adkm-backup-20261103-000000-cccc-inc.zip";
  const B = "adkm-backup-20261104-000000-dddd.zip";
  const B1 = "adkm-backup-20261105-000000-eeee-inc.zip";
  const ALL = [A, A1, A2, B, B1];
  const withSidecars = (names: string[]) => names.flatMap((n) => [n, sidecarOf(n)]);

  it("prunes a baseline together with its whole following chain, oldest chain first", async () => {
    const mod = await loadBackup();
    expect(mod.planPrune(withSidecars(ALL), 2)).toEqual(
      withSidecars([A, A1, A2]).sort(),
    );
    expect(mod.planPrune(withSidecars(ALL), 4)).toEqual(withSidecars([A, A1, A2]).sort());
    expect(mod.planPrune(withSidecars(ALL), 5)).toEqual([]);
  });

  it("keeps the newest chain whole even when it alone exceeds `keep`", async () => {
    const mod = await loadBackup();
    // keep=1 can never split B from B1; it drops the old chain and keeps both.
    expect(mod.planPrune(withSidecars(ALL), 1)).toEqual(withSidecars([A, A1, A2]).sort());
    // A lone chain is never pruned, whatever `keep` says.
    expect(mod.planPrune(withSidecars([B, B1]), 1)).toEqual([]);
    expect(mod.planPrune(withSidecars([A, A1, A2]), 1)).toEqual([]);
  });

  it("never leaves an increment without its baseline for any keep value", async () => {
    const mod = await loadBackup();
    for (let keep = 1; keep <= 7; keep += 1) {
      const deleted = new Set(mod.planPrune(withSidecars(ALL), keep));
      const kept = ALL.filter((name) => !deleted.has(name));
      expect(kept.length, `keep=${keep}`).toBeGreaterThan(0);
      for (const name of kept) {
        if (!/-inc\.(zip|adkmenc)$/.test(name)) continue;
        // The baseline of the kept increment's chain must survive too.
        const baseline = name < B ? A : B;
        expect(deleted.has(baseline), `keep=${keep}: ${baseline} deleted while ${name} kept`).toBe(false);
      }
    }
  });
});

describe("chain replay", () => {
  async function buildThreeRunChain(mod: BackupModule) {
    const docs: Record<string, string> = { "a.adoc": "A-v1", "b.md": "B-v1", "d.md": "D-v1" };
    const mtimes: Record<string, number> = { "a.adoc": 1000, "b.md": 1000, "d.md": 1000 };
    const vault = makeVault(docs, mtimes);
    const { io, files } = makeFolder();

    const r1 = await mod.runBackup(vault, io, { ...OPTS, now: T0, incremental: true });
    // inc 1: modify a.adoc, add c.md, delete b.md
    docs["a.adoc"] = "A-v2";
    mtimes["a.adoc"] = 2000;
    docs["c.md"] = "C-v1";
    delete docs["b.md"];
    const r2 = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 1000, incremental: true });
    // inc 2: modify c.md, add e.md, delete d.md
    docs["c.md"] = "C-v2";
    mtimes["c.md"] = 3000;
    docs["e.md"] = "E-v1";
    delete docs["d.md"];
    const r3 = await mod.runBackup(vault, io, { ...OPTS, now: T0 + 2000, incremental: true });

    if (!r1.ok || !r2.ok || !r3.ok) throw new Error("chain build failed");
    expect(r1.incremental).toBe(false);
    expect(r2.incremental && r3.incremental).toBe(true);
    return { files, r1, r2, r3 };
  }

  it("replays baseline + every increment into the final vault state", async () => {
    const mod = await loadBackup();
    const { files, r1, r2, r3 } = await buildThreeRunChain(mod);
    const members = await openMembers(mod, files, [r1.name, r2.name, r3.name]);

    const plan = mod.resolveChainReplay(members);
    expect(plan.target).toBe(r3.name);
    expect(plan.chain).toEqual([r1.name, r2.name, r3.name]);
    expect(plan.broken).toBeNull();

    const replayed = await mod.replayChain(members, plan.chain);
    expect(replayed.relPaths).toEqual([".obsidian/app.json", "a.adoc", "c.md", "e.md"]);
    expect(new TextDecoder().decode(await replayed.readEntry("a.adoc"))).toBe("A-v2");
    expect(new TextDecoder().decode(await replayed.readEntry("c.md"))).toBe("C-v2");
    expect(new TextDecoder().decode(await replayed.readEntry("e.md"))).toBe("E-v1");
    await expect(replayed.readEntry("b.md")).rejects.toThrow(/not found/);
    expect(replayed.relPaths).not.toContain("adkm-manifest.json");

    // The combined handle drives the existing restore flow end to end.
    const restore = makeRestoreIO();
    const summary = await mod.restoreEntries("restore-token", replayed, restore.io);
    expect(summary.written).toBe(4);
    expect([...restore.written.keys()].sort()).toEqual([
      ".obsidian/app.json",
      "a.adoc",
      "c.md",
      "e.md",
    ]);
    expect(new TextDecoder().decode(restore.written.get("c.md")!)).toBe("C-v2");
  });

  it("replays a chain prefix when an older archive is the newest selected one", async () => {
    const mod = await loadBackup();
    const { files, r1, r2 } = await buildThreeRunChain(mod);
    const mid = mod.resolveChainReplay(await openMembers(mod, files, [r1.name, r2.name]));
    expect(mid.target).toBe(r2.name);
    expect(mid.chain).toEqual([r1.name, r2.name]);
    expect(mid.broken).toBeNull();
    const replayed = await mod.replayChain(await openMembers(mod, files, [r1.name, r2.name]), mid.chain);
    // At r2: b.md was deleted, d.md is untouched and still present, c.md was added.
    expect(replayed.relPaths).toEqual([".obsidian/app.json", "a.adoc", "c.md", "d.md"]);

    const base = mod.resolveChainReplay(await openMembers(mod, files, [r1.name]));
    expect(base.target).toBe(r1.name);
    expect(base.chain).toEqual([r1.name]);
    expect(base.broken).toBeNull();
    const baseReplay = await mod.replayChain(await openMembers(mod, files, [r1.name]), base.chain);
    expect(baseReplay.relPaths).toEqual([".obsidian/app.json", "a.adoc", "b.md", "d.md"]);
  });

  it("reports missing-baseline and falls back to the selected archive alone", async () => {
    const mod = await loadBackup();
    const { files, r3 } = await buildThreeRunChain(mod);
    const members = await openMembers(mod, files, [r3.name]);
    const plan = mod.resolveChainReplay(members);
    expect(plan).toEqual({ target: r3.name, chain: [r3.name], broken: "missing-baseline" });
    const replayed = await mod.replayChain(members, plan.chain);
    expect(replayed.relPaths).toEqual([".obsidian/app.json", "c.md", "e.md"]);
  });

  it("reports missing-link when an intermediate archive is absent", async () => {
    const mod = await loadBackup();
    const { files, r1, r3 } = await buildThreeRunChain(mod);
    const plan = mod.resolveChainReplay(await openMembers(mod, files, [r1.name, r3.name]));
    expect(plan).toEqual({ target: r3.name, chain: [r3.name], broken: "missing-link" });
  });

  it("does not mistake a legacy archive's user file named like the metadata member", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "adkm-manifest.json": "user data", "a.adoc": "A" };
    const vault = makeVault(docs);
    const { io, files } = makeFolder();
    const r = await mod.runBackup(vault, io, { ...OPTS, now: T0, incremental: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const members = await openMembers(mod, files, [r.name]);
    const plan = mod.resolveChainReplay(members);
    expect(plan.broken).toBeNull();
    const replayed = await mod.replayChain(members, plan.chain);
    expect(replayed.relPaths).toEqual([".obsidian/app.json", "a.adoc", "adkm-manifest.json"]);
    expect(new TextDecoder().decode(await replayed.readEntry("adkm-manifest.json"))).toBe("user data");
  });

  it("reports corrupt-manifest when an incremental archive lacks chain metadata", async () => {
    const mod = await loadBackup();
    const { files, r1 } = await buildThreeRunChain(mod);
    const zip = new JSZip();
    zip.file("only.md", "partial");
    const orphanName = "adkm-backup-20261121-000000-dddd-inc.zip";
    files.set(orphanName, await zip.generateAsync({ type: "uint8array" }));
    const plan = mod.resolveChainReplay(await openMembers(mod, files, [r1.name, orphanName]));
    expect(plan).toEqual({ target: orphanName, chain: [orphanName], broken: "corrupt-manifest" });
  });

  it("replays an encrypted incremental chain after decryption", async () => {
    const mod = await loadBackup();
    const docs: Record<string, string> = { "a.adoc": "A-v1" };
    const mtimes: Record<string, number> = { "a.adoc": 1000 };
    const vault = makeVault(docs, mtimes);
    const { io, files } = makeFolder();
    const credential = { password: "correct horse battery", recoveryCode: mod.generateRecoveryCode() };

    const r1 = await mod.runEncryptedBackup(vault, io, { ...OPTS, now: T0, incremental: true }, credential);
    docs["a.adoc"] = "A-v2";
    mtimes["a.adoc"] = 2000;
    docs["new.md"] = "N";
    const r2 = await mod.runEncryptedBackup(vault, io, { ...OPTS, now: T0 + 1000, incremental: true }, credential);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    expect(r1.incremental).toBe(false);
    expect(r2.incremental).toBe(true);
    expect(r2.name).toMatch(/-inc\.adkmenc$/);
    expect(files.has(r2.name)).toBe(true);

    const members = [];
    for (const name of [r1.name, r2.name]) {
      const opened = await mod.openRestoreArchive(files.get(name)!, { password: credential.password });
      members.push({
        name,
        relPaths: opened.relPaths,
        readEntry: opened.readEntry,
        manifest: await mod.readArchiveManifest(opened),
      });
    }
    const plan = mod.resolveChainReplay(members);
    expect(plan).toEqual({ target: r2.name, chain: [r1.name, r2.name], broken: null });
    const replayed = await mod.replayChain(members, plan.chain);
    expect(replayed.relPaths).toEqual([".obsidian/app.json", "a.adoc", "new.md"]);
    expect(new TextDecoder().decode(await replayed.readEntry("a.adoc"))).toBe("A-v2");
  });
});
