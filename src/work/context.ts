import { isTextMedia, selectionRangeKey, type CallOptions, type Selection } from "@themelios/core";
import type { Materials } from "@themelios/content";
import {
  maxWorkContextBytes,
  type WorkQueryContext,
  type WorkUse,
  type WorkView,
} from "./contracts.js";

const fieldLimit = 6;
const activeLimit = 3;
const fragmentBytes = 400;

/** Captures only selected, readable UTF-8 fragments as evidence in the query context. */
export async function collectWorkContext(
  work: WorkView,
  uses: readonly WorkUse[],
  materials: Materials,
  call?: CallOptions,
): Promise<WorkQueryContext> {
  const fieldKeys = [
    "objective",
    "focus",
    ...work.state.questions
      .filter(({ state }) => state === "open")
      .map(({ key }) => "question:" + key),
    ...work.state.decisions
      .filter(({ state }) => state === "active")
      .map(({ key }) => "decision:" + key),
  ];
  const sources = [...work.state.active, ...uses.flatMap(({ selections }) => selections)];
  const candidates = [
    ...new Map(
      sources.map((item) => [item.ref + "#" + selectionRangeKey(item.range), item]),
    ).values(),
  ];
  let remaining = maxWorkContextBytes;

  async function select(source: Selection) {
    if (!remaining) return undefined;
    if (!isTextMedia(materials.inspect(source.ref).mediaType)) return undefined;
    if (source.range && source.range.kind !== "text") return undefined;
    const limit = Math.min(fragmentBytes, remaining);
    const base = source.range?.start ?? 0;
    const text = await materials.text(source, call);
    let end = 0;
    let length = 0;
    for (const symbol of text) {
      const bytes = Buffer.byteLength(symbol);
      if (length + bytes > limit) break;
      length += bytes;
      end += symbol.length;
    }
    if (!length) return undefined;
    remaining -= length;
    return {
      text: text.slice(0, end),
      selection: {
        ref: source.ref,
        range: { kind: "text" as const, start: base, end: base + length },
      },
    };
  }

  const fields: WorkQueryContext["fields"] = [];
  for (const key of fieldKeys) {
    if (fields.length === fieldLimit) break;
    const selection = work.fields[key];
    const fragment = selection ? await select(selection) : undefined;
    if (fragment) fields.push({ key, ...fragment });
  }
  const active: WorkQueryContext["active"] = [];
  for (const source of candidates) {
    if (active.length === activeLimit || !remaining) break;
    const fragment = await select(source);
    if (fragment) active.push(fragment);
  }
  return { work: work.revision, namespace: work.namespace.ref, fields, active };
}
