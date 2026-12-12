#!/usr/bin/env node
/**
 * Folder-graph benchmark — pure build layer only.
 *
 * Measures the cost of `buildFolderGraph` + LOD visibility + representative
 * edge aggregation on a synthetic vault, and reports the node / edge counts the
 * Canvas2D simulation would receive in the folded view, an unfolded folder and a
 * deeper depth cap. This does NOT run the d3 layout or the canvas paint step;
 * those are covered by `graph-scale-bench.ts` and the jsdom shell test.
 *
 * Usage:
 *   node scripts/folder-graph-bench.ts [--count=1000] [--runs=9]
 */
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";

const argv = process.argv.slice(2);
function flagInt(name: string, fallback: number): number {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  if (hit) return Number(hit.slice(name.length + 1));
  const idx = argv.indexOf(name);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return Number(argv[idx + 1]);
  return fallback;
}
const COUNT = flagInt("--count", 1000);
const RUNS = flagInt("--runs", 9);

function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

const { createServer } = await import("vite");
const viteConfig = {
  configFile: false,
  root: resolve(import.meta.dirname, ".."),
  logLevel: "error",
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true },
} as const;

const server = await createServer(viteConfig);
try {
  const {
    buildFolderGraph,
    buildRepresentativeEdges,
    selectVisible,
    normalizePath,
    ROOT_FOLDER_ID,
  } = await server.ssrLoadModule("/src/features/graph/folderGraph.ts");

  // 10 top folders with two nested levels, notes spread across them (typical
  // vault layout); a slice of the notes also lives one level deeper.
  const folders: string[] = Array.from({ length: 10 }, (_, f) => `f${String(f).padStart(3, "0")}`);
  const notes: { id: string; label: string; resolved: boolean; degree: number }[] = [];
  for (let i = 0; i < COUNT; i += 1) {
    const folder = folders[i % folders.length];
    const sub = i % 3 === 0 ? "/sub" : "";
    const id = `${folder}${sub}/n${String(i).padStart(5, "0")}.adoc`;
    notes.push({ id, label: `n${i}`, resolved: true, degree: 2 });
  }
  const noteKeys = new Set(notes.map((n) => normalizePath(n.id)));

  const random = rng(0x5f3759df);
  const entries: { sourcePath: string; target: string; status: "resolved" | "broken" | "unresolved" }[] = [];
  for (const note of notes) {
    for (let k = 0; k < 2; k += 1) {
      const roll = random();
      let status: "resolved" | "broken" | "unresolved";
      if (roll < 0.7) status = "resolved";
      else if (roll < 0.85) status = "broken";
      else status = "unresolved";
      let target: string;
      if (status === "resolved") {
        const other = notes[Math.floor(random() * notes.length)];
        target = other.id;
      } else if (status === "broken") {
        target = `missing/ghost-${Math.floor(random() * COUNT)}.adoc`;
      } else {
        target = "{{attribute}}";
      }
      entries.push({ sourcePath: note.id, target, status });
    }
  }

  const resolver = (target: string): string | null => {
    const key = normalizePath(target);
    return noteKeys.has(key) ? target : null;
  };

  type Counts = { folders: number; docs: number; folder: number; docFolder: number; doc: number; internal: number };
  const measure = (collapsed: Set<string>, depthCap: number): Counts => {
    const visibility = selectVisible(graph, { collapsed, depthCap });
    const edges = buildRepresentativeEdges(graph, visibility, { showInternal: true });
    const counts: Counts = {
      folders: visibility.visibleFolders.size,
      docs: visibility.visibleDocs.size,
      folder: 0,
      docFolder: 0,
      doc: 0,
      internal: 0,
    };
    for (const e of edges) {
      if (e.internal) counts.internal += 1;
      else if (e.source.kind === "doc" && e.target.kind === "doc") counts.doc += 1;
      else if (e.source.kind === "folder" && e.target.kind === "folder") counts.folder += 1;
      else counts.docFolder += 1;
    }
    return counts;
  };

  // Warm module + jit.
  buildFolderGraph(notes, entries, { resolveTarget: resolver });

  const buildMs: number[] = [];
  let lastGraph: ReturnType<typeof buildFolderGraph> | null = null;
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = performance.now();
    lastGraph = buildFolderGraph(notes, entries, { resolveTarget: resolver });
    buildMs.push(performance.now() - t0);
  }

  const graph = lastGraph!;
  const allFolders: string[] = [...graph.folders.keys()].filter((k) => k !== ROOT_FOLDER_ID);
  const foldedAll = new Set(allFolders);
  const foldedExceptFirst = new Set(allFolders.filter((k) => k !== folders[0]));

  const lodMs: number[] = [];
  let folded = { folders: 0, docs: 0, folder: 0, docFolder: 0, doc: 0, internal: 0 };
  let unfolded = folded;
  let cap3 = folded;
  for (let r = 0; r < RUNS; r += 1) {
    const t0 = performance.now();
    const a = measure(foldedAll, 1);
    const b = measure(foldedExceptFirst, 1);
    const c = measure(foldedExceptFirst, 3);
    lodMs.push(performance.now() - t0);
    if (r === 0) {
      folded = a;
      unfolded = b;
      cap3 = c;
    }
  }

  const median = (xs: number[]) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  const show = (label: string, c: Counts) =>
    `${label}: sim_nodes=${c.folders + c.docs} folders=${c.folders} docs=${c.docs} ` +
    `edges folder=${c.folder} doc-folder=${c.docFolder} doc=${c.doc} internal=${c.internal}`;

  console.log(`folder-graph bench  notes=${COUNT} entries=${entries.length} runs=${RUNS}`);
  console.log(`build median_ms=${round(median(buildMs))} min=${round(Math.min(...buildMs))} max=${round(Math.max(...buildMs))}`);
  console.log(`LOD(select+representative edges x3) median_ms=${round(median(lodMs))} min=${round(Math.min(...lodMs))} max=${round(Math.max(...lodMs))}`);
  console.log(`folders(total)=${graph.folders.size} docs(total)=${graph.docs.size} refs=${graph.refs.length}`);
  console.log(show("folded depth 1", folded));
  console.log(show(`unfolded ${folders[0]} depth 1`, unfolded));
  console.log(show(`unfolded ${folders[0]} depth 3`, cap3));
} catch (err) {
  console.error("folder-graph bench failed:", err);
  process.exit(1);
} finally {
  await server.close();
}
