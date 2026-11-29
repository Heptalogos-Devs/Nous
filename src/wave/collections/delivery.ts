import type { Materials } from "@themelios/content";
import { appError, selectionRangeKey, type CallOptions, type Selection } from "@themelios/core";
import { excerpt } from "../passages.js";
import type { CollectionQuery, CollectionQueryResult } from "./contracts.js";
import { createLocalizer } from "./localize.js";

export type CollectionHit = CollectionQueryResult["hits"][number];
export type TokenCount = (text: string) => number;

function documentOrder(
  ordered: readonly CollectionHit[],
  groupLimit: number,
  passageLimit: number,
) {
  const groups = new Map<string, CollectionHit[]>();
  for (const hit of ordered) {
    const group = groups.get(hit.group) ?? [];
    group.push(hit);
    groups.set(hit.group, group);
  }
  return {
    basis: new Map([...groups].map(([key, hits]) => [key, hits[0]!.score])),
    rows: [...groups.values()]
      .slice(0, groupLimit)
      .flatMap((hits) =>
        hits
          .sort((a, b) => Number(!a.selection.range) - Number(!b.selection.range))
          .slice(0, passageLimit),
      ),
  };
}

type Fragment = { text: string; selection: Selection };
type Cost = (text: string) => number;
type Budget = { remaining: number; cost: Cost; covered: Set<string> };

function makeBudget(input: CollectionQuery, countTokens?: TokenCount): Budget {
  const unit = input.delivery_budget?.unit ?? "bytes";
  if (unit === "tokens" && !countTokens) throw appError("content.tokenizer_unavailable");
  const cost =
    unit === "bytes"
      ? Buffer.byteLength
      : unit === "characters"
        ? (text: string) => Array.from(text).length
        : countTokens!;
  return { remaining: input.delivery_budget?.amount ?? 16_000, cost, covered: new Set() };
}

const fragmentKey = ({ ref, range }: Selection) => ref + selectionRangeKey(range);

function fitPrefix(selected: Fragment, budget: Budget): Fragment {
  const { cost, remaining } = budget;
  if (cost(selected.text) <= remaining) return selected;
  const chars = Array.from(selected.text);
  let end = 0;
  let high = chars.length;
  while (end < high) {
    const midpoint = Math.ceil((end + high) / 2);
    if (cost(chars.slice(0, midpoint).join("")) <= remaining) end = midpoint;
    else high = midpoint - 1;
  }
  const text = chars.slice(0, end).join("");
  if (!text) return { text: "", selection: selected.selection };
  const range = selected.selection.range;
  const start = range?.kind === "text" ? range.start : 0;
  return {
    text,
    selection: {
      ref: selected.selection.ref,
      range: { kind: "text", start, end: start + Buffer.byteLength(text) },
    },
  };
}

function chargeBody(body: Fragment, budget: Budget) {
  budget.remaining -= budget.cost(body.text);
  if (body.text) budget.covered.add(fragmentKey(body.selection));
}

function chargeSupport(parts: Fragment[], budget: Budget) {
  const supportContext: Fragment[] = [];
  const sharedContext: Selection[] = [];
  for (const part of parts) {
    const identity = fragmentKey(part.selection);
    if (budget.covered.has(identity)) sharedContext.push(part.selection);
    else if (budget.cost(part.text) <= budget.remaining) {
      chargeBody(part, budget);
      supportContext.push(part);
    }
  }
  return { supportContext, ...(sharedContext.length && { sharedContext }) };
}

async function deliverHit(
  materials: Materials,
  row: CollectionHit,
  input: CollectionQuery,
  budget: Budget,
  call?: CallOptions,
): Promise<CollectionHit> {
  const selected = input.delivery_budget
    ? row
    : budget.remaining > 0
      ? await excerpt(materials, row.selection, call)
      : { text: "", selection: row.selection };
  const body = fitPrefix(selected, budget);
  chargeBody(body, budget);
  return { ...row, ...body, ...(row.supportContext && chargeSupport(row.supportContext, budget)) };
}

/** Delivers one ordered evidence view using exact source coordinates and its requested budget. */
export async function deliver(
  materials: Materials,
  ordered: readonly CollectionHit[],
  input: CollectionQuery,
  call?: CallOptions,
  countTokens?: TokenCount,
) {
  const groups = new Map<string, CollectionQueryResult["groups"][number]>();
  const hits: CollectionHit[] = [];
  const byDocument = input.grouping === "document";
  const order = byDocument
    ? documentOrder(ordered, input.top_k, input.passages_per_group)
    : { rows: ordered.slice(0, input.top_k), basis: new Map<string, number>() };
  const localize = createLocalizer(materials, input.text, call);
  const budget = makeBudget(input, countTokens);
  for (const original of order.rows) {
    const row = original.scoredRanges ? original : await localize(original);
    const hit = await deliverHit(materials, row, input, budget, call);
    hits.push(hit);
    if (!byDocument) continue;
    const existing = groups.get(hit.group);
    if (existing) existing.passages.push(hit);
    else
      groups.set(hit.group, {
        key: hit.group,
        title: hit.title,
        score: order.basis.get(hit.group) ?? hit.score,
        passages: [hit],
      });
  }
  return { hits, groups: [...groups.values()] };
}
