import type { Materials } from "@themelios/content";
import { throwIfAborted, type CallOptions, type Selection } from "@themelios/core";
import { markdownForSearch, type RevisionSummary } from "../manuscripts/index.js";
import type { WaveHit } from "./contracts.js";

const passageBytes = 1_600;
const deliveredBytes = 16_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface Passage {
  record: RevisionSummary;
  selection: Selection;
  text: string;
  embeddingText: string;
}

function safeEnd(bytes: Uint8Array, start: number, limit: number): number {
  let end = Math.min(start + limit, bytes.length);
  while (end > start && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return end;
}

/** Keep exact UTF-8 source ranges while composing the text sent to the embedding model. */
export async function* passages(
  materials: Materials,
  record: RevisionSummary,
  options?: CallOptions,
) {
  let emitted = false;
  for (const block of await materials.structure(record.bodyRef, options)) {
    const range = block.selection.range;
    if (range?.kind !== "text") continue;
    const bytes = encoder.encode(block.text);
    let start = 0;
    while (start < bytes.length) {
      throwIfAborted(options?.signal);
      const end = safeEnd(bytes, start, passageBytes);
      const text = decoder.decode(bytes.subarray(start, end));
      const normalized = markdownForSearch(text).trim();
      if (normalized) {
        emitted = true;
        yield {
          record,
          text,
          selection: {
            ref: record.bodyRef,
            range: { kind: "text", start: range.start + start, end: range.start + end },
          },
          embeddingText: [record.title, normalized].filter(Boolean).join("\n\n"),
        } satisfies Passage;
      }
      start = end;
    }
  }
  if (!emitted && record.title) {
    yield {
      record,
      ...(await excerpt(materials, { ref: record.bodyRef }, options)),
      embeddingText: record.title,
    } satisfies Passage;
  }
}

/** Carries the exact text spanning an adopted path when it fits one embedding input. */
export async function pathPassage(
  materials: Materials,
  record: RevisionSummary,
  occurrences: readonly Selection[],
  options?: CallOptions,
): Promise<Passage | undefined> {
  let start = Infinity;
  let end = 0;
  for (const { ref, range } of occurrences) {
    if (ref !== record.bodyRef || range?.kind !== "text") return;
    start = Math.min(start, range.start);
    end = Math.max(end, range.end);
  }
  if (start >= end || end - start > passageBytes) return;
  const selection: Selection = { ref: record.bodyRef, range: { kind: "text", start, end } };
  const text = await materials.text(selection, options);
  const normalized = markdownForSearch(text).trim();
  if (normalized) {
    return {
      record,
      selection,
      text,
      embeddingText: [record.title, normalized].filter(Boolean).join("\n\n"),
    };
  }
}

export async function excerpt(materials: Materials, selection: Selection, options?: CallOptions) {
  const text = await materials.text(selection, options);
  const bytes = encoder.encode(text);
  if (!bytes.length || bytes.length <= passageBytes) return { text, selection };
  const end = safeEnd(bytes, 0, passageBytes);
  const start = selection.range?.kind === "text" ? selection.range.start : 0;
  return {
    text: decoder.decode(bytes.subarray(0, end)),
    selection: { ref: selection.ref, range: { kind: "text" as const, start, end: start + end } },
  };
}

export function boundDeliveries(hits: WaveHit[]): WaveHit[] {
  let bytes = deliveredBytes;
  return hits.map(({ passage, ...hit }) => {
    if (!passage || bytes === 0) return hit;
    const text = encoder.encode(passage.text);
    const range = passage.selection.range;
    if (text.length <= bytes) {
      bytes -= text.length;
      return { ...hit, passage };
    }
    if (range?.kind !== "text") return hit;
    const length = safeEnd(text, 0, bytes);
    bytes = 0;
    if (!length) return hit;
    const selection = {
      ref: passage.selection.ref,
      range: { ...range, end: range.start + length },
    };
    return {
      ...hit,
      selection,
      passage: { text: decoder.decode(text.subarray(0, length)), selection },
    };
  });
}
