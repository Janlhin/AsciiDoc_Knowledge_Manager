/**
 * Editor `;` snippet completion (issue #471) — typing `;trigger` (at line
 * start or after whitespace) suggests snippets under the configured snippet
 * folder; accepting expands the body with `$0` / `$SELECTION` semantics.
 * Mirrors the native CM6 `@codemirror/autocomplete` path used by
 * slashCommands / tagCompletion (features must never import compat).
 */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import type { GeodeApp } from "@app/AppContext";
import { expandSnippet, loadSnippets, snippetCandidates, snippetTrigger } from "@core/snippets";

/** CM6 completion source — append to the autocompletion `override` array. */
export function snippetCompletionSource(app: GeodeApp) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = ctx.state.sliceDoc(line.from, ctx.pos);
    const hit = snippetTrigger(before);
    if (hit === null) return null;
    const from = ctx.pos - hit.query.length - 1; // offset of the `;`
    const snippets = await loadSnippets(app.vault);
    const matches = snippetCandidates(snippets, hit.query);
    if (matches.length === 0) return null;
    // Selected-text wrap: the selection must start exactly where the typed
    // trigger ends — then the expansion replaces trigger + selection and
    // `$SELECTION` receives the selected text. Other selections are ignored.
    const sel = ctx.state.selection.main;
    const wraps = !sel.empty && sel.from === ctx.pos;
    const selectionText = wraps ? ctx.state.sliceDoc(sel.from, sel.to) : "";
    const options: Completion[] = matches.map((snippet) => ({
      label: snippet.trigger,
      detail: snippet.description || snippet.path,
      apply: (view: EditorView, _c: Completion, applyFrom: number, applyTo: number) => {
        const expanded = expandSnippet(snippet.body, selectionText);
        view.dispatch({
          changes: {
            from: applyFrom,
            to: wraps ? applyTo + selectionText.length : applyTo,
            insert: expanded.text,
          },
          selection: { anchor: applyFrom + expanded.cursor },
        });
      },
    }));
    // filter:false — pre-ranked with fuzzyMatch; no validFor → CM re-runs this
    // source on every keystroke so the list narrows live.
    return { from, options, filter: false };
  };
}
