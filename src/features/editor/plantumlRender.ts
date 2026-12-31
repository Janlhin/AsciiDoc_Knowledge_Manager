/**
 * Issue #477: explicit, on-demand PlantUML rendering for the reading view.
 *
 * `[plantuml,svg]` blocks are rendered by `core/adocRenderBlocks.ts` into a
 * local `.geode-plantuml[data-plantuml]` source placeholder. Rendering them
 * requires Kroki (external network), which the WebView CSP blocks for
 * automatic requests — so nothing is fetched until the reader clicks the
 * explicit "Render PlantUML" button added here. The click goes through the
 * shared `httpRequest` transport (Rust-side on desktop, CSP-free) and the
 * returned SVG is sanitized with the same allowlist as every other fragment.
 *
 * Export never calls this module: exported documents keep the readable source.
 */
import { sanitizeHtml } from "@core/htmlSanitize";
import type { I18nKey } from "@core/i18n";
import { base64ToBytes, httpRequest } from "@core/net";

export type PlantUmlRenderer = (source: string) => Promise<string>;
export type PlantUmlTranslate = (
  key: I18nKey,
  params?: Record<string, string | number>,
) => string;

export interface HydratePlantUmlOptions {
  /** Override the network renderer (tests / future renderers). */
  render?: PlantUmlRenderer;
  /** Localizer for the button / status text; falls back to the key itself. */
  translate?: PlantUmlTranslate;
}

export const KROKI_PLANTUML_SVG_URL = "https://kroki.io/plantuml/svg";

/** Default explicit renderer: POST the diagram source to Kroki and return SVG. */
export async function renderPlantUmlWithKroki(source: string): Promise<string> {
  const response = await httpRequest({
    url: KROKI_PLANTUML_SVG_URL,
    method: "POST",
    contentType: "text/plain",
    bodyText: source,
  });
  const text = new TextDecoder().decode(base64ToBytes(response.bodyBase64));
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Kroki HTTP ${response.status}`);
  }
  if (!/<svg[\s>]/i.test(text)) {
    throw new Error("Kroki returned no SVG");
  }
  return text;
}

/**
 * Add the explicit render button to every un-hydrated `.geode-plantuml`
 * placeholder under `root`. Idempotent (a re-run skips bound blocks); a failed
 * render keeps the source fallback and shows an inline error. Never throws.
 */
export function hydratePlantUml(
  root: HTMLElement,
  options: HydratePlantUmlOptions = {},
): void {
  const render = options.render ?? renderPlantUmlWithKroki;
  const tr: PlantUmlTranslate = options.translate ?? ((key) => String(key));
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(".geode-plantuml[data-plantuml]"));
  for (const block of blocks) {
    if (block.querySelector('[data-testid="plantuml-render-button"]')) continue;
    const source = block.getAttribute("data-plantuml") ?? "";

    const actions = document.createElement("div");
    actions.className = "geode-plantuml-actions";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "geode-plantuml-render";
    button.setAttribute("data-testid", "plantuml-render-button");
    button.textContent = tr("preview.plantumlRenderButton");
    button.title = tr("preview.plantumlRenderHint");
    const status = document.createElement("span");
    status.className = "geode-plantuml-status";
    status.setAttribute("role", "status");
    actions.append(button, status);
    block.appendChild(actions);

    button.addEventListener("click", () => {
      if (button.disabled) return;
      button.disabled = true;
      status.classList.remove("is-error");
      status.textContent = tr("preview.plantumlRendering");
      void render(source)
        .then((svg) => {
          // Defense in depth: sanitize whatever the renderer returned.
          const safeSvg = sanitizeHtml(svg);
          let output = block.querySelector<HTMLElement>(".geode-plantuml-output");
          if (!output) {
            output = document.createElement("div");
            output.className = "geode-plantuml-output";
            block.insertBefore(output, actions);
          }
          output.innerHTML = safeSvg;
          status.textContent = "";
        })
        .catch((err: unknown) => {
          status.textContent = tr("preview.plantumlRenderFailed", {
            error: err instanceof Error ? err.message : String(err),
          });
          status.classList.add("is-error");
        })
        .finally(() => {
          button.disabled = false;
        });
    });
  }
}
