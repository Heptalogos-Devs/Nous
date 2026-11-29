import type { CallOptions } from "@themelios/core";
import { terms } from "../../lexical/search.js";
import { nativeRetrieval } from "../native.js";
import type {
  CollectionData,
  CollectionExpression,
  CollectionFilter,
  CollectionQuery,
  CollectionQueryResult,
} from "./contracts.js";
import { deliver, type CollectionHit } from "./delivery.js";
import { invalid, lookup } from "./materialize.js";
import { collectionQuery, type QueryDependencies } from "./query.js";
import { compareCollectionPoints, sortPoint, temporalAt, type DomainProvider } from "./time.js";

export function intersect(
  left: CollectionFilter | undefined,
  right: CollectionFilter | undefined,
): CollectionFilter | undefined {
  if (!left || !right) return left ?? right;
  const a = left.candidate_keys;
  const b = right.candidate_keys;
  const keys = a && b ? a.filter((key) => b.includes(key)) : (a ?? b);
  return {
    times: [...left.times, ...right.times],
    include_unknown: left.include_unknown && right.include_unknown,
    ...(keys && { candidate_keys: keys }),
  };
}

export async function fuse(
  values: readonly CollectionHit[][],
  call?: CallOptions,
  lane = "rrf",
  options?: { weights?: number[]; k?: number },
): Promise<CollectionHit[]> {
  const hits = new Map<string, CollectionHit>();
  for (const rows of values) {
    for (const row of rows) {
      const prior = hits.get(row.candidate);
      hits.set(
        row.candidate,
        prior ? { ...prior, channels: { ...prior.channels, ...row.channels } } : row,
      );
    }
  }
  if (!hits.size) return [];
  if (values.length === 1 && options === undefined) return [...hits.values()];
  const ordered = [...hits.values()];
  const ids = new Map(ordered.map((hit, index) => [hit.candidate, BigInt(index + 1)]));
  const native = await nativeRetrieval();
  const result = await native.reciprocalRankFusion(
    values.map((items, index) => ({
      ids: items.map(({ candidate }) => ids.get(candidate)!),
      weight: options?.weights?.[index] ?? 1,
    })),
    {
      ...(call?.signal && { signal: call.signal }),
      ...(options?.k !== undefined && { k: options.k }),
    },
  );
  return result.map(({ id, value }, index) => {
    const hit = ordered[Number(id) - 1]!;
    return {
      ...hit,
      lane,
      score: value,
      channels: { ...hit.channels, [lane]: { score: value, rank: index + 1 } },
    };
  });
}

function applyOrdering(
  data: CollectionData,
  values: CollectionHit[],
  preferences: { prefer: string[]; avoid: string[]; sort?: string | undefined },
  domains?: DomainProvider,
) {
  const { prefer, avoid, sort } = preferences;
  let order = values;
  if (prefer.length || avoid.length) {
    const candidates = new Map(data.candidates.map((item) => [item.key, item]));
    const normalized = (expression: string) => terms(expression);
    const scores = new Map(
      values.map(({ candidate, title, text }) => {
        const tags = candidates.get(candidate)!.concepts;
        const words = new Set(terms([title, text, ...tags].filter(Boolean).join(" ")));
        const covered = (expression: string) =>
          tags.includes(expression) || normalized(expression).every((word) => words.has(word));
        return [candidate, prefer.filter(covered).length - avoid.filter(covered).length];
      }),
    );
    order = [...order].sort((a, b) => scores.get(b.candidate)! - scores.get(a.candidate)!);
  }
  if (!sort) return order;
  const [axis, direction = "desc", ...extra] = sort.split(",");
  if (
    extra.length ||
    !["occurred", "observed", "formed", "valid", "recorded"].includes(axis!) ||
    (direction !== "asc" && direction !== "desc")
  )
    invalid("invalid time order", sort);
  const points = new Map(
    order.map(({ candidate }) => {
      const item = lookup(data.candidates, candidate, "candidate");
      const point = sortPoint(
        temporalAt(data, item, axis as CollectionFilter["times"][number]["axis"]),
      );
      return [candidate, point];
    }),
  );
  const distinct = new Set([...points.values()].flatMap((point) => (point ? [point.domain] : [])));
  if (distinct.size > 1) invalid("time ordering spans different domains", sort);
  return [...order].sort((a, b) => {
    const left = points.get(a.candidate);
    const right = points.get(b.candidate);
    if (!left || !right) return Number(!left) - Number(!right);
    return compareCollectionPoints(left, right, domains) * (direction === "asc" ? 1 : -1);
  });
}

function commonBranches(sets: CollectionHit[][]) {
  const keys = sets.map((rows) => new Set(rows.map(({ candidate }) => candidate)));
  const common = keys
    .slice(1)
    .reduce((shared, candidates) => shared.intersection(candidates), keys[0]!);
  return sets.map((rows) => rows.filter(({ candidate }) => common.has(candidate)));
}

/** Executes independently grounded branches and joins their exact candidate identities. */
export async function composeQuery(
  deps: QueryDependencies,
  data: CollectionData,
  input: CollectionQuery,
  evaluate: (raw: CollectionQuery, call?: CallOptions) => Promise<CollectionQueryResult>,
  call?: CallOptions,
) {
  const branches: { query: string; candidates: string[] }[] = [];
  const traces: CollectionQueryResult[] = [];
  async function branch(
    node: CollectionExpression,
    filter?: CollectionFilter,
    priorCore: string[] = [],
    depth = 0,
  ): Promise<CollectionHit[]> {
    if (depth > 16 || branches.length >= 64) invalid("query expression exceeds its branch limit");
    const candidate_filter = intersect(filter, node.candidate_filter);
    const core = [...new Set([...priorCore, ...node.core_concepts])];
    let ranked: CollectionHit[];
    if (node.kind === "term") {
      const result = await evaluate(
        {
          ...input,
          text: node.text || input.text,
          candidate_filter,
          core_concepts: core,
          expression: undefined,
          aspects: [],
          prefer: [],
          avoid: [],
          sort: undefined,
        },
        call,
      );
      ranked = result.hits;
      branches.push({ query: result.query, candidates: ranked.map(({ candidate }) => candidate) });
      traces.push(result);
    } else {
      const sets: CollectionHit[][] = [];
      for (const child of node.children)
        sets.push(await branch(child, candidate_filter, core, depth + 1));
      ranked = await fuse(node.kind === "all" ? commonBranches(sets) : sets, call);
    }
    const result = applyOrdering(data, ranked, node, deps.timeDomains);
    return node.limit === undefined ? result : result.slice(0, node.limit);
  }
  const { expression, aspects, candidate_filter } = input;
  if (new Set(aspects).size !== aspects.length) invalid("duplicate query aspect");
  const term = (text: string): CollectionExpression => ({
    kind: "term",
    text,
    children: [],
    core_concepts: [],
    prefer: [],
    avoid: [],
  });
  const root =
    expression ??
    (aspects.length
      ? {
          ...term(input.text),
          kind: "any" as const,
          children: [...(input.text ? [input.text] : []), ...aspects].map(term),
        }
      : term(input.text));
  const ordered = applyOrdering(
    data,
    await branch(root, candidate_filter, input.core_concepts),
    input,
    deps.timeDomains,
  );
  const { hits, groups } = await deliver(deps.materials, ordered, input, call, deps.countTokens);
  const first = traces[0] ?? (await collectionQuery(deps, data, input, call, { raw: true }));
  const thinking = traces.flatMap((trace) => trace.thinking ?? []);
  const counterevidence = new Map(
    traces
      .flatMap((trace) => trace.counterevidence ?? [])
      .map((association) => [association.key, association]),
  );
  return {
    ...first,
    query: input.text,
    hits,
    groups,
    branches,
    ...(thinking.length > 0 && { thinking }),
    ...(input.include_counterevidence && { counterevidence: [...counterevidence.values()] }),
  };
}
