import type { CandidateRanking, Rows, RunOptions } from "@heptalogos/nexus";
import { Database as Sqlite } from "bun:sqlite";
import type { Materials } from "@themelios/content";
import { appError, throwIfAborted, type CallOptions } from "@themelios/core";
import {
  ftsContentWeights,
  ftsTokenizer,
  matchTerms,
  maxMatchTerms,
  terms,
} from "../../lexical/search.js";
import { Embeddings, embeddingProfile, type EmbeddingModels } from "../embeddings.js";
import { nativeRetrieval } from "../native.js";
import type {
  CollectionCandidate,
  CollectionContextFragment,
  CollectionData,
  CollectionQuery,
  CollectionQueryResult,
} from "./contracts.js";
import { embeddingText, invalid, lookup, selections } from "./materialize.js";
import { graphInputs } from "./native.js";
import { deliver, type CollectionHit, type TokenCount } from "./delivery.js";
import { scopeMatcher, temporalAt, type DomainProvider } from "./time.js";
import { queryDirection } from "../weighted-query.js";

export interface QueryDependencies {
  materials: Materials;
  embeddings: Embeddings;
  models: () => EmbeddingModels;
  countTokens?: TokenCount;
  timeDomains?: DomainProvider;
}
export interface QueryExecution {
  raw?: boolean;
  recall?: "original" | "enhanced" | "localField" | "transferField";
  vectors?: Map<string, Float32Array>;
}

type Lane = { score: number; rank: number };
type Row = {
  candidate: CollectionCandidate;
  body: string;
  channels: Record<string, Lane>;
  score: number;
  lane: string;
  selectedPath?: CollectionCandidate["paths"][number];
};

export async function contextTexts(
  materials: Materials,
  items: readonly CollectionContextFragment[],
  call?: CallOptions,
) {
  if (new Set(items.map(({ key }) => key)).size !== items.length) invalid("duplicate context key");
  return Promise.all(
    [...items]
      .sort((a, b) => a.sequence - b.sequence)
      .map(async (item) => {
        if (item.text !== undefined) return { ...item, text: item.text, selections: [] };
        const { artifact, selector } = item.content!;
        const scope = await selections(
          materials,
          { ref: materials.resolve(artifact) },
          selector,
          call,
        );
        return {
          ...item,
          text: (await Promise.all(scope.map((selection) => materials.text(selection, call)))).join(
            "\n\n",
          ),
          selections: scope,
        };
      }),
  );
}

export function scoped(
  data: CollectionData,
  filter: CollectionQuery["candidate_filter"],
  domains?: DomainProvider,
) {
  if (!filter) return data.candidates;
  const keys = filter.candidate_keys && new Set(filter.candidate_keys);
  if (keys) for (const key of keys) lookup(data.candidates, key, "candidate");
  const matchers = filter.times.map(({ axis, range }) => ({
    axis,
    match: scopeMatcher(range, domains),
  }));
  return data.candidates.filter((candidate) => {
    if (keys && !keys.has(candidate.key)) return false;
    return matchers.every(({ axis, match }) => {
      const state = match(temporalAt(data, candidate, axis));
      return state === "matches" || (state === "unknown" && filter.include_unknown);
    });
  });
}

function lexical(rows: Row[], phrase: string) {
  const words = [...new Set(terms(phrase))].slice(0, maxMatchTerms);
  if (!words.length || !rows.length) return [];
  const db = new Sqlite(":memory:");
  try {
    db.exec(`CREATE VIRTUAL TABLE corpus USING fts5(
      ordinal UNINDEXED, title, body, tokenize = "${ftsTokenizer}"
    )`);
    const insert = db.prepare("INSERT INTO corpus VALUES (?, ?, ?)");
    db.transaction(() => {
      for (const [index, row] of rows.entries()) {
        insert.run(index, terms(row.candidate.title ?? "").join(" "), terms(row.body).join(" "));
      }
    })();
    const expression = matchTerms(words);
    return db
      .query<{ ordinal: number; value: number }, [string]>(
        `SELECT CAST(ordinal AS INTEGER) AS ordinal, -bm25(corpus, 0, ${ftsContentWeights}) AS value FROM corpus WHERE corpus MATCH ? ORDER BY value DESC, ordinal`,
      )
      .all(expression)
      .map(({ ordinal, value }, index) => {
        const row = rows[ordinal]!;
        row.channels.bm25 = { score: value, rank: index + 1 };
        return row;
      });
  } finally {
    db.close();
  }
}

function resolveCore(data: CollectionData, input: string[]) {
  return input.map((token) => {
    const keyed = data.concepts.find(({ key }) => key === token);
    if (keyed) return keyed.key;
    const matched = data.concepts.filter(({ label, aliases }) =>
      [label, ...aliases].includes(token),
    );
    if (matched.length !== 1)
      invalid(matched.length ? "ambiguous core concept" : "unknown core concept", token);
    return matched[0]!.key;
  });
}

function order(values: { row: Row; score: number }[], lane: string) {
  return values.map(({ row, score }, index) => {
    row.channels[lane] = { score, rank: index + 1 };
    return row;
  });
}

type Mode = NonNullable<CollectionQuery["mode"]>;
type Context = Awaited<ReturnType<typeof contextTexts>>;
type Native = Awaited<ReturnType<typeof nativeRetrieval>>;
type GraphInputs = ReturnType<typeof graphInputs>;
type GraphObservation = Awaited<ReturnType<Awaited<ReturnType<Native["createModel"]>>["observe"]>>;
interface Ranking {
  ordered: Row[];
  scoreLane: string;
  thinking?: CollectionQueryResult["thinking"];
  thinkingUnavailable?: CollectionQueryResult["thinkingUnavailable"];
  active?: NonNullable<CollectionQueryResult["trace"]>["concepts"];
  dtscFallback?: string | undefined;
}

function candidateScope(data: CollectionData, input: CollectionQuery, domains?: DomainProvider) {
  const allowed = scoped(data, input.candidate_filter, domains);
  const pool = input.candidate_pool;
  if (!pool) return { allowed, chosen: allowed, ranks: undefined };
  if (![data.snapshot.id, data.snapshot.identifier].includes(pool.snapshot))
    invalid("candidate pool belongs to another snapshot", pool.snapshot);
  const ranks = new Map(pool.entries.map(({ candidate, lanes }) => [candidate, lanes]));
  if (ranks.size !== pool.entries.length) invalid("duplicate candidate pool entry");
  for (const key of ranks.keys()) lookup(data.candidates, key, "candidate");
  const byKey = new Map(allowed.map((item) => [item.key, item]));
  const chosen = pool.entries.flatMap(({ candidate }) => {
    const hit = byKey.get(candidate);
    return hit ? [hit] : [];
  });
  return { allowed, chosen, ranks };
}

async function readCandidates(
  materials: Materials,
  scope: ReturnType<typeof candidateScope>,
  mode: Mode,
  call?: CallOptions,
) {
  const rows: Row[] = [];
  for (const candidate of scope.chosen) {
    throwIfAborted(call?.signal);
    rows.push({
      candidate,
      body: await materials.text(candidate.selection, call),
      channels: { ...scope.ranks?.get(candidate.key) },
      score: 0,
      lane: mode,
    });
  }
  return rows;
}

function verifyReadout(mode: Mode, input: CollectionQuery, data: CollectionData) {
  if (mode !== "lexical") {
    if (!data.space) throw appError("nous.wave_space_invalid");
    return;
  }
  if (input.candidate_pool || input.vector || input.thinking_stages.length)
    invalid("lexical mode cannot use vector, pool, or Thinking controls");
  if (input.explore) throw appError("nous.wave_topology_missing");
}

function usesGraph(
  mode: Mode,
  input: CollectionQuery,
  data: CollectionData,
  execution: QueryExecution,
) {
  return (
    ["tagmemo", "rivermemo", "dtsc"].includes(mode) ||
    input.thinking_stages.length > 0 ||
    (execution.recall !== undefined && execution.recall !== "original") ||
    (mode === "hybrid" && data.concepts.length > 0)
  );
}

function boundVector(
  data: CollectionData,
  input: CollectionQuery,
  profile: ReturnType<typeof embeddingProfile>,
) {
  const ref = input.vector!;
  if (
    ref.fingerprint !== profile.fingerprint ||
    ref.dimensions !== data.space!.dimensions ||
    ref.space !== profile.id
  )
    invalid("query vector belongs to a different space");
  return ref;
}

async function vectorInputs(
  deps: QueryDependencies,
  data: CollectionData,
  input: CollectionQuery,
  rows: Row[],
  topology: boolean,
  context: Context,
  execution: QueryExecution,
  call?: CallOptions,
) {
  const { embeddings, models } = deps;
  const native = await nativeRetrieval();
  const client = models();
  const { model, fingerprint, dimensions: dimension } = data.space!;
  const profile = embeddingProfile(client, model);
  if (profile.fingerprint !== fingerprint)
    throw appError("nous.wave_space_changed", { details: { snapshot: data.snapshot.identifier } });
  const cueTexts = input.cues.map(({ label, description }) => [label, description].join("\n"));
  const conceptTexts = topology
    ? data.concepts.map(({ label, description, aliases }) =>
        [label, description, ...aliases].join("\n"),
      )
    : [];
  const texts = [
    ...rows.map(({ candidate, body }) => embeddingText(candidate, body)),
    ...conceptTexts,
    ...(topology ? cueTexts : []),
  ];
  const base = input.vector
    ? await embeddings.readVector(boundVector(data, input, profile), call)
    : topology
      ? input.text
      : [input.text, ...cueTexts].join("\n\n");
  const memoKey = JSON.stringify([
    input.vector ?? base,
    context.map(({ text, weight }) => [text, weight]),
  ]);
  const { values } = await embeddings.documents(client, model, profile, texts, call);
  const direction =
    execution.vectors?.get(memoKey) ??
    (await queryDirection(native, embeddings, client, model, base, context, call));
  execution.vectors?.set(memoKey, direction);
  const simpleRows = {
    ids: rows.map((_, index) => BigInt(index + 1)),
    values: values.subarray(0, rows.length * dimension),
    dimension,
  };
  return { native, values, direction, dimension, simpleRows, conceptCount: conceptTexts.length };
}

type Vectors = Awaited<ReturnType<typeof vectorInputs>>;

async function cosineRows(
  native: Native,
  direction: Float32Array,
  simpleRows: Rows,
  rows: Row[],
  lane: string,
  run: RunOptions,
) {
  const scores = await native.cosineScores(direction, simpleRows, run);
  return order(
    scores.map(({ id, value }) => ({ row: rows[Number(id) - 1]!, score: value })),
    lane,
  );
}

async function observeGraph(
  graph: GraphInputs,
  vectors: Vectors,
  input: CollectionQuery,
  core: string[],
  contextQuery: string,
  rowCount: number,
  run: RunOptions,
  data: CollectionData,
) {
  const { native, direction, values, dimension, conceptCount } = vectors;
  const model = await native.createModel(graph.model, {
    ...run,
    ...(data.buildConfig && { config: data.buildConfig }),
  });
  const catalog = await model.bindCandidates(graph.candidates, run);
  const observe = await model.observe(
    {
      vector: direction,
      ...(contextQuery && { text: contextQuery }),
      coreConcepts: core.map((key) => graph.conceptIds.get(key)!),
      anchors: input.cues.map(({ is_core }, index) => {
        const offset = (rowCount + conceptCount + index) * dimension;
        return {
          role: is_core ? "core" : "related",
          vector: values.subarray(offset, offset + dimension),
        };
      }),
    },
    { ...run, ...(input.native?.observe && { config: input.native.observe }) },
  );
  return { catalog, observe };
}

const graphReadout = {
  lexical: "cosine",
  dense: "cosine",
  tagmemo: "tagMemo",
  rivermemo: "river",
  hybrid: "river",
  dtsc: "dtsc",
} as const;

function graphOptions(
  data: CollectionData,
  input: CollectionQuery,
  graph: GraphInputs,
  mode: Mode,
  run: RunOptions,
) {
  const candidateKey = new Map(graph.candidates.map(({ id }) => [graph.named.get(id)!.key, id]));
  const thinkingStages = input.thinking_stages.map((stage) => ({
    label: stage.name,
    limit: stage.top_k,
    candidates: stage.candidates.flatMap((key) => {
      lookup(data.candidates, key, "Thinking candidate");
      const id = candidateKey.get(key);
      return id === undefined ? [] : [id];
    }),
  }));
  const readout = graphReadout[mode];
  const config =
    readout === "dtsc" ? input.native?.dtsc : readout === "river" ? input.native?.river : undefined;
  return {
    ...run,
    readout,
    ...(config && { config }),
    ...(thinkingStages.length && { thinkingStages }),
    ...(thinkingStages.length &&
      input.native?.thinking && { thinkingConfig: input.native.thinking }),
  };
}

function pathReadout(evaluation: CandidateRanking, graph: GraphInputs, rows: Row[], lane: string) {
  const byKey = new Map(rows.map((row) => [row.candidate.key, row]));
  return order(
    evaluation.rows.map((hit) => {
      const row = byKey.get(graph.named.get(hit.id)!.key)!;
      const path = hit.river?.selectedPath ?? hit.dtsc?.selectedPath;
      if (path) {
        const declared = graph.paths.get(hit.id)?.get(path.path);
        if (declared)
          row.selectedPath = {
            ...declared,
            steps: path.positions.map((index) => declared.steps[index]!),
          };
      }
      return { row, score: hit.value };
    }),
    lane,
  );
}

function thinkingReadout(evaluation: CandidateRanking, graph: GraphInputs) {
  return evaluation.thinking?.map(({ label, selections }) => ({
    name: label,
    selections: selections.map((result) => {
      const path =
        result.selectedPath && graph.paths.get(result.candidate)?.get(result.selectedPath.path);
      return {
        candidate: graph.named.get(result.candidate)!.key,
        score: result.value,
        relation: result.relation,
        parents: result.parents.map((parent) => graph.named.get(parent)!.key),
        ...(path && { path }),
        ...(result.route && {
          route: {
            from: graph.conceptNames.get(result.route.from)!,
            to: graph.conceptNames.get(result.route.to)!,
            hop: result.route.hop,
            flow: result.route.flow,
          },
        }),
      };
    }),
  }));
}

function absentRoute(
  stages: CollectionQuery["thinking_stages"],
  thinking: Ranking["thinking"],
  observe: GraphObservation,
) {
  if (!stages.length || thinking?.some(({ selections }) => selections.length)) return undefined;
  return observe.diagnostics().transitions.length > 0
    ? ("no_grounded_route" as const)
    : ("records_missing" as const);
}

async function graphRanking(
  data: CollectionData,
  input: CollectionQuery,
  rows: Row[],
  mode: Mode,
  vectors: Vectors,
  core: string[],
  contextQuery: string,
  recall: QueryExecution["recall"],
  run: RunOptions,
): Promise<Ranking> {
  const graph = graphInputs(
    data,
    rows.map(({ candidate }) => candidate),
    vectors.values,
    vectors.dimension,
  );
  const { observe, catalog } = await observeGraph(
    graph,
    vectors,
    input,
    core,
    contextQuery,
    rows.length,
    run,
    data,
  );
  const evaluation = await observe.evaluate(catalog, graphOptions(data, input, graph, mode, run));
  const active = input.include_trace
    ? observe.diagnostics().activeConcepts.map(({ concept, energy }) => ({
        key: graph.conceptNames.get(concept)!,
        energy,
      }))
    : undefined;
  const thinking = thinkingReadout(evaluation, graph);
  const metadata = {
    active,
    thinking,
    thinkingUnavailable: absentRoute(input.thinking_stages, thinking, observe),
    dtscFallback: evaluation.summary.dtscFallback,
  };
  const scoreLane = mode === "hybrid" ? "rivermemo" : mode;
  const ordered = pathReadout(evaluation, graph, rows, scoreLane);
  if (!recall || recall === "original") return { ...metadata, ordered, scoreLane };
  const field = observe.recallVectors().find(({ kind }) => kind === recall);
  const recalled = field
    ? await cosineRows(vectors.native, field.vector, vectors.simpleRows, rows, recall, run)
    : [];
  return { ...metadata, ordered: recalled, scoreLane: recall };
}

async function fusedRows(vectors: Vectors, rows: Row[], lanes: Row[][], run: RunOptions) {
  const ids = new Map(rows.map((row, index) => [row.candidate.key, BigInt(index + 1)]));
  const ranked = await vectors.native.reciprocalRankFusion(
    lanes.map((lane) => ({
      ids: lane.map(({ candidate }) => ids.get(candidate.key)!),
      weight: 1,
    })),
    run,
  );
  return order(
    ranked.map(({ id, value }) => ({ row: rows[Number(id) - 1]!, score: value })),
    "rrf",
  );
}

async function rankCollectionVectors(
  deps: QueryDependencies,
  data: CollectionData,
  input: CollectionQuery,
  rows: Row[],
  mode: Mode,
  bm25: Row[],
  core: string[],
  contextQuery: string,
  context: Context,
  execution: QueryExecution,
  call?: CallOptions,
): Promise<Ranking> {
  if (!rows.length) return { ordered: [], scoreLane: mode };
  const topology = usesGraph(mode, input, data, execution);
  const vectors = await vectorInputs(deps, data, input, rows, topology, context, execution, call);
  const run = call?.signal ? { signal: call.signal } : {};
  const dense = await cosineRows(
    vectors.native,
    vectors.direction,
    vectors.simpleRows,
    rows,
    "dense",
    run,
  );
  const ranking = topology
    ? await graphRanking(
        data,
        input,
        rows,
        mode,
        vectors,
        core,
        contextQuery,
        execution.recall,
        run,
      )
    : { ordered: dense, scoreLane: "dense" };
  if (mode !== "hybrid" || input.candidate_pool) return ranking;
  return {
    ...ranking,
    ordered: await fusedRows(vectors, rows, [bm25, ranking.ordered], run),
    scoreLane: "rrf",
  };
}

export async function collectionQuery(
  deps: QueryDependencies,
  data: CollectionData,
  input: CollectionQuery,
  call?: CallOptions,
  execution: QueryExecution = {},
): Promise<CollectionQueryResult> {
  const { materials } = deps;
  const mode = input.mode ?? (data.space ? "hybrid" : "lexical");
  verifyReadout(mode, input, data);
  const scope = candidateScope(data, input, deps.timeDomains);
  const { allowed, chosen } = scope;
  const rows = await readCandidates(materials, scope, mode, call);
  const core = resolveCore(data, input.core_concepts);
  const context = await contextTexts(materials, input.context, call);
  const contextQuery = [
    input.text,
    ...context.filter(({ weight }) => weight > 0).map(({ text }) => text),
    ...input.cues.map(({ label }) => label),
  ]
    .join("\n\n")
    .trim();
  const bm25 =
    !input.candidate_pool && (mode === "lexical" || mode === "hybrid")
      ? lexical(rows, contextQuery)
      : [];
  const ranking: Ranking =
    mode === "lexical"
      ? { ordered: bm25, scoreLane: "bm25" }
      : await rankCollectionVectors(
          deps,
          data,
          input,
          rows,
          mode,
          bm25,
          core,
          contextQuery,
          context,
          execution,
          call,
        );
  const { ordered, scoreLane, thinking, thinkingUnavailable, active, dtscFallback } = ranking;
  const orderedHits = ordered.map((row): CollectionHit => {
    const { candidate, channels, selectedPath, body } = row;
    const score = channels[scoreLane]!.score;
    const document = lookup(data.documents, candidate.content_document, "content");
    const origins = document.origins;
    return {
      candidate: candidate.key,
      group: candidate.group,
      title: candidate.title,
      score,
      lane: scoreLane,
      text: body,
      selection: candidate.selection,
      origins,
      channels,
      ...(selectedPath && { selectedPath }),
    };
  });
  const { hits, groups } = execution.raw
    ? { hits: orderedHits, groups: [] }
    : await deliver(materials, orderedHits, input, call, deps.countTokens);
  const relevant = new Set(
    hits.flatMap((hit) => lookup(chosen, hit.candidate, "candidate").concepts),
  );
  return {
    snapshot: data.snapshot,
    mode,
    query: input.text,
    hits,
    groups,
    ...(thinking && { thinking }),
    ...(thinkingUnavailable && { thinkingUnavailable }),
    ...(input.include_counterevidence && {
      counterevidence: data.associations.filter(
        ({ polarity, source, target }) =>
          polarity === "negative" && (relevant.has(source) || relevant.has(target)),
      ),
    }),
    ...(input.include_trace && {
      trace: {
        lanes: [...new Set(rows.flatMap(({ channels }) => Object.keys(channels)))],
        allowed: allowed.length,
        recalled: rows.length,
        fragments: context.map(({ key }) => key),
        core,
        ...(active && { concepts: active }),
        ...(dtscFallback && { dtscFallback }),
      },
    }),
  };
}
