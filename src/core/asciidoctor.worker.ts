/**
 * P1-3: AsciiDoc conversion worker.
 *
 * `@asciidoctor/core` is a WASM/JS converter; on a large .adoc file it occupies
 * the renderer thread for the whole conversion. This worker owns the module and
 * converts source strings off-thread. Link localisation and sanitisation stay on
 * the caller side (they are cheap string passes over the returned fragment).
 */
import { buildAdocAttributes } from "./asciidoctorAttributes";

interface ConversionRequest {
  id: number;
  /** Issue #277 P1: idle preload of `@asciidoctor/core` without converting. */
  warmup?: boolean;
  source?: string;
  options?: { attributes?: Record<string, string> };
  /** Vault-relative base dir passed through to the converter's `base_dir`. */
  baseDir?: string;
}

/**
 * A4 Tier 2 reservation only: the response may carry AST-derived anchors
 * back to the caller. The worker does NOT populate this field yet — no
 * `getCatalog().getRefs()` / `sourcemap` run in this slice. The channel is
 * optional on both ends, so old callers and old workers keep working.
 */
interface ConversionResponse {
  id: number;
  html?: string;
  warmed?: boolean;
  error?: string;
  computeMs?: number;
  /** Reserved for the Tier 2 exact-anchor backfill; `undefined` for now. */
  anchors?: unknown[];
}

interface AdocModule {
  convert(source: string, options?: Record<string, unknown>): Promise<string> | string;
}

let modulePromise: Promise<AdocModule> | null = null;

function loadAsciidoctor(): Promise<AdocModule> {
  if (!modulePromise) {
    modulePromise = import("@asciidoctor/core")
      .then((m) => m as unknown as AdocModule)
      .catch((err: unknown) => {
        modulePromise = null;
        throw err;
      });
  }
  return modulePromise;
}

const ctx = self as unknown as {
  postMessage(message: ConversionResponse): void;
  onmessage: ((event: MessageEvent<ConversionRequest>) => void) | null;
};

ctx.onmessage = (event) => {
  const { id, warmup, source = "", options, baseDir } = event.data;
  void (async () => {
    const t0 = performance.now();
    try {
      const mod = await loadAsciidoctor();
      if (warmup) {
        ctx.postMessage({ id, warmed: true, computeMs: performance.now() - t0 });
        return;
      }
      const raw = await mod.convert(source, {
        standalone: false,
        // secure disables include:: and file-reading attributes
        safe: "secure",
        ...(baseDir !== undefined ? { base_dir: baseDir } : {}),
        // `icons: font` + localized `*-caption` emits
        // `<i class="fa icon-*" title="<caption>">`; CSS renders the title text
        // offline without shipping Font Awesome (asciidoc-live pattern).
        // See asciidoctorAttributes.ts.
        attributes: {
          ...buildAdocAttributes(),
          ...(options?.attributes ?? {}),
        },
      });
      ctx.postMessage({ id, html: String(raw), computeMs: performance.now() - t0 });
    } catch (err) {
      ctx.postMessage({
        id,
        error: err instanceof Error ? err.message : String(err),
        computeMs: performance.now() - t0,
      });
    }
  })();
};

export {};
