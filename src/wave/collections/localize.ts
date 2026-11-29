import type { Materials, TextBlock } from "@themelios/content";
import type { CallOptions, Selection } from "@themelios/core";
import { terms } from "../../lexical/search.js";
import type { CollectionHit } from "./delivery.js";

type TextRange = Extract<NonNullable<Selection["range"]>, { kind: "text" }>;
type Fragment = { selection: Selection; text: string };

function selection(ref: string, start: number, end: number): Selection {
  return { ref, range: { kind: "text", start, end } };
}

function lines(block: TextBlock): Fragment[] {
  const range = block.selection.range;
  if (range?.kind !== "text") return [];
  let start = range.start;
  return (block.text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((text) => {
    const end = start + Buffer.byteLength(text);
    const result = { selection: selection(block.selection.ref, start, end), text };
    start = end;
    return result;
  });
}

function inside(outer: TextRange, inner: TextRange) {
  return outer.start <= inner.start && outer.end >= inner.end;
}

function addHeading(headings: TextBlock[], block: TextBlock) {
  const depth = block.depth ?? 1;
  while ((headings.at(-1)?.depth ?? 0) >= depth) headings.pop();
  headings.push(block);
}

function supportingHeadings(blocks: TextBlock[], range: TextRange) {
  const headings: TextBlock[] = [];
  let container: TextBlock | undefined;
  for (const block of blocks) {
    const current = block.selection.range;
    if (current?.kind !== "text" || current.start > range.start) break;
    if (block.kind === "heading" && current.end <= range.start) addHeading(headings, block);
    if ((block.kind === "table" || block.kind === "code") && inside(current, range))
      container = block;
  }
  return { headings, container };
}

function containerSupport(container?: TextBlock) {
  if (!container) return [];
  const parts = lines(container);
  if (container.kind === "table") return parts.slice(0, 2);
  if (parts.length < 2) return [];
  const first = parts[0]!;
  const last = parts.at(-1)!;
  const fence = first.text.trim().slice(0, 3);
  if (fence !== "```" && fence !== "~~~") return [];
  return last.text.trim().startsWith(fence) ? [first, last] : [first];
}

function locateBody(
  hit: CollectionHit,
  blocks: TextBlock[],
  overlap: (text: string) => number,
): Fragment {
  const original = { selection: hit.selection, text: hit.text };
  if (hit.selection.range) return original;
  const matching = blocks.filter(({ kind, text }) => kind !== "heading" && overlap(text) > 0);
  const best = matching.sort((a, b) => overlap(b.text) - overlap(a.text))[0];
  if (!best) return original;
  if (best.kind === "table" || best.kind === "code") {
    const line = lines(best)
      .filter(({ text }) => overlap(text) > 0)
      .sort((a, b) => overlap(b.text) - overlap(a.text))[0];
    if (line) return line;
  }
  return { selection: best.selection, text: best.text };
}

function visibleBlocks(blocks: TextBlock[], scope: Selection["range"]) {
  return scope?.kind !== "text"
    ? blocks
    : blocks.filter(
        ({ selection: part }) => part.range?.kind === "text" && inside(scope, part.range),
      );
}

/** Resolves lexical matches and their document structure into original byte selections. */
export function createLocalizer(materials: Materials, query: string, call?: CallOptions) {
  const words = new Set(terms(query));
  const scopes = new Map<string, Promise<TextBlock[]>>();
  const overlap = (text: string) => new Set(terms(text).filter((word) => words.has(word))).size;
  return async (hit: CollectionHit) => {
    const original = hit.selection;
    const ref = original.ref;
    if (!words.size || (original.range && original.range.kind !== "text")) return hit;
    const pending = scopes.get(ref) ?? materials.structure(ref, call);
    scopes.set(ref, pending);
    const scope = hit.origins.find((item) => item.ref === ref)?.range;
    const blocks = visibleBlocks(await pending, scope);
    const body = locateBody(hit, blocks, overlap);
    const range = body.selection.range;
    if (range?.kind !== "text") return hit;
    const { headings, container } = supportingHeadings(blocks, range);
    const support = [
      ...headings.map(({ selection, text }) => ({ selection, text })),
      ...containerSupport(container),
    ];
    return {
      ...hit,
      ...body,
      scoredRanges: [original],
      supportContext: support.filter(
        ({ selection }) => selection.range?.kind !== "text" || !inside(range, selection.range),
      ),
    };
  };
}
