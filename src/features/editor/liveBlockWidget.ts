/**
 * R56 — shared cursor-aware block-widget machinery, extracted from R55 live tables so
 * #⑱ live-render items (tables, mermaid, …) reuse one implementation.
 *
 * A `spec.ranges(state)` yields document-order block ranges; each line-aligned range
 * the selection is NOT inside is REPLACED by `spec.widget(source, from)` (a block
 * widget). Selection-inside → no widget (source shows for editing). Block decorations
 * MUST come from a StateField — a ViewPlugin block decoration crashes the DocView
 * (`RangeSet.spans`, R55). atomicRanges keeps the caret from parking inside the
 * replaced range (mirrors the frontmatter field). The document is never modified —
 * the widget is a pure view layer; the source is always one selection/click away.
 */
import {
  type EditorState,
  type Extension,
  RangeSetBuilder,
  type SelectionRange,
  StateField,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, type WidgetType } from "@codemirror/view";

export interface BlockWidgetSpec {
  /** eligible block ranges, document-order with ascending `from` (RangeSetBuilder) */
  ranges: (state: EditorState) => Array<{ from: number; to: number }>;
  /** the block widget for a range whose source is `state.sliceDoc(from, to)` */
  widget: (source: string, from: number) => WidgetType;
}

interface Candidate {
  from: number;
  to: number;
  deco: Decoration;
}

type CandidatesOf = (state: EditorState) => Candidate[];

/** Candidate ranges and their widgets depend only on the immutable `Text`, not
 *  on the selection: cache them per doc (scoped to one extension instance so
 *  widgets never leak between editors) so cursor moves never re-run expensive
 *  `spec.ranges` / `spec.widget` (e.g. markdown rendering for live math). */
function makeCandidates(spec: BlockWidgetSpec): CandidatesOf {
  const cache = new WeakMap<object, Candidate[]>();
  return (state: EditorState): Candidate[] => {
    const doc = state.doc;
    const cached = cache.get(doc);
    if (cached) return cached;
    const out: Candidate[] = [];
    for (const { from, to } of spec.ranges(state)) {
      // a block-replace decoration must be line-aligned; a node nested in a blockquote /
      // list / indentation starts mid-line, and a mid-line block widget corrupts the
      // view (R55 review) — skip it, keeping its source.
      if (from !== doc.lineAt(from).from) continue;
      out.push({
        from,
        to,
        deco: Decoration.replace({ widget: spec.widget(state.sliceDoc(from, to), from), block: true }),
      });
    }
    cache.set(doc, out);
    return out;
  };
}

function buildDecos(state: EditorState, getCandidates: CandidatesOf): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const sel = state.selection.ranges;
  for (const { from, to, deco } of getCandidates(state)) {
    // reveal source (no widget) when a cursor/selection touches the block
    if (sel.some((r) => r.from <= to && r.to >= from)) continue;
    builder.add(from, to, deco);
  }
  return builder.finish();
}

/** Selection-only transaction: map the existing decorations and toggle only the
 *  blocks touched by the old/new selection, instead of rebuilding every widget. */
function mapSelection(
  value: DecorationSet,
  state: EditorState,
  prevRanges: readonly SelectionRange[],
  getCandidates: CandidatesOf,
): DecorationSet {
  const nextRanges = state.selection.ranges;
  const touched = getCandidates(state).filter(
    ({ from, to }) =>
      nextRanges.some((r) => r.from <= to && r.to >= from) ||
      prevRanges.some((r) => r.from <= to && r.to >= from),
  );
  if (touched.length === 0) return value;
  const add: Array<{ from: number; to: number; value: Decoration }> = [];
  let filterFrom = touched[0].from;
  let filterTo = touched[0].to;
  for (const c of touched) {
    if (c.from < filterFrom) filterFrom = c.from;
    if (c.to > filterTo) filterTo = c.to;
    if (!nextRanges.some((r) => r.from <= c.to && r.to >= c.from)) {
      add.push({ from: c.from, to: c.to, value: c.deco });
    }
  }
  return value.update({
    add,
    filter: (from, to) => !touched.some((c) => c.from === from && c.to === to),
    filterFrom,
    filterTo,
  });
}

/** A live-preview block-widget extension built from `spec`. Rebuilds on doc
 *  change so entering/leaving a block toggles render↔source; selection-only
 *  changes map the existing decorations. */
export function liveBlockWidgets(spec: BlockWidgetSpec): Extension {
  const getCandidates = makeCandidates(spec);
  const field = StateField.define<DecorationSet>({
    create: (state) => buildDecos(state, getCandidates),
    update: (value, tr) => {
      if (tr.docChanged) return buildDecos(tr.state, getCandidates);
      if (tr.selection) {
        return mapSelection(value, tr.state, tr.startState.selection.ranges, getCandidates);
      }
      return value.map(tr.changes);
    },
    provide: (f) => [
      EditorView.decorations.from(f),
      EditorView.atomicRanges.of((view) => view.state.field(f, false) ?? Decoration.none),
    ],
  });
  return field;
}
