import { jsonSchema, type CallOptions } from "@themelios/core";
import { defineSettings, settingMetadata } from "@themelios/runtime/settings";
import { z } from "zod";
import {
  collectionMode,
  collectionNativeSettings,
  type CollectionData,
  type CollectionQuery,
  type CollectionQueryResult,
} from "./contracts.js";
import { deliver, type CollectionHit } from "./delivery.js";
import { evaluatePassages, type EvaluationModels } from "./evaluate.js";
import { fuse, intersect } from "./expression.js";
import { invalid, lookup } from "./materialize.js";
import { createLocalizer } from "./localize.js";
import {
  collectionQuery,
  contextTexts,
  scoped,
  type QueryDependencies,
  type QueryExecution,
} from "./query.js";

const key = z.string().min(1);
const reference = z.strictObject({ node: key, port: key });
const nodeSchema = z.strictObject({
  id: key,
  operator: key,
  inputs: z.record(key, z.union([reference, z.array(reference).min(1)])).default({}),
  parameters: z.record(key, jsonSchema).default({}),
});
const programSchema = z.strictObject({
  nodes: z.array(nodeSchema).min(1).max(128),
  outputs: z.strictObject({ evidence: reference, thinking: reference.optional() }),
});
export type WaveProgram = z.output<typeof programSchema>;
export type WavePrograms = Readonly<Record<string, WaveProgram>>;
export const waveProgramSettings = defineSettings({
  schema: z.strictObject({
    wave: z
      .strictObject({
        programs: z.record(key, programSchema).default({}),
        defaultProgram: key.optional(),
        tokenizerPath: key.optional(),
        tokenizerConfigPath: key.optional(),
        native: collectionNativeSettings.optional(),
      })
      .prefault({}),
  }),
  fields: {
    "/wave/programs/*": settingMetadata("settings", "/wave/programs/*", "next-call"),
    "/wave/defaultProgram": settingMetadata("settings", "/wave/defaultProgram", "next-call"),
    "/wave/tokenizerPath": settingMetadata("settings", "/wave/tokenizerPath", "next-call"),
    "/wave/tokenizerConfigPath": settingMetadata(
      "settings",
      "/wave/tokenizerConfigPath",
      "next-call",
    ),
    ...Object.fromEntries(
      Object.keys(collectionNativeSettings.shape).map((key) => {
        const path = "/wave/native/" + key;
        return [path, settingMetadata("settings", path, "next-call")];
      }),
    ),
  },
});

type Port =
  | "text"
  | "vector"
  | "signal"
  | "stages"
  | "observation"
  | "candidates"
  | "pool"
  | "ranked"
  | "passages"
  | "selected"
  | "evidence"
  | "routes";
type Signature = { inputs: Record<string, Port | readonly [Port]>; outputs: Record<string, Port> };
type Reference = z.output<typeof reference>;
type ProgramNode = z.output<typeof nodeSchema>;
type Ranking = CollectionHit[];
type Recall = NonNullable<QueryExecution["recall"]>;
type Evidence = Pick<CollectionQueryResult, "hits" | "groups">;
type Value =
  | string
  | Ranking
  | CollectionQuery["thinking_stages"]
  | CollectionQueryResult["thinking"]
  | Evidence;
type ProgramModels = () => EvaluationModels;

interface ProgramRun {
  deps: QueryDependencies;
  data: CollectionData;
  input: CollectionQuery;
  ranker: ProgramModels;
  call: CallOptions | undefined;
  raw: boolean;
  memo: Map<string, Float32Array>;
}

type Rank = (
  mode: CollectionQuery["mode"],
  scope?: Ranking,
  text?: string,
  recall?: Recall,
  stages?: CollectionQuery["thinking_stages"],
) => Promise<CollectionQueryResult>;

interface OperatorRun {
  node: ProgramNode;
  program: ProgramRun;
  rank: Rank;
  read(ref: Reference): Value;
  input<T extends Value>(port: string): T;
  candidatesFrom(port: string): Ranking[];
  limit(rows: Ranking): Ranking;
}

type ExecuteOperator = (run: OperatorRun) => Record<string, Value> | Promise<Record<string, Value>>;

function defineOperator(
  inputs: Signature["inputs"],
  outputs: Signature["outputs"],
  execute: ExecuteOperator,
) {
  return { inputs, outputs, execute };
}

function lexicalCandidates(port: string): ExecuteOperator {
  return async ({ input, limit, rank }) => ({
    candidates: limit((await rank("lexical", undefined, input<string>(port))).hits),
  });
}

function rankedReadout(mode: "rivermemo" | "dtsc", port: string): ExecuteOperator {
  return async ({ input, limit, rank }) => ({
    ranked: limit((await rank(mode, input<Ranking>(port))).hits),
  });
}

const operators = {
  "vcp.observe": defineOperator(
    { signal: "signal" },
    { observation: "observation", enhanced: "vector", local: "vector", transfer: "vector" },
    ({ input }) => ({
      observation: input<string>("signal"),
      enhanced: "enhanced",
      local: "localField",
      transfer: "transferField",
    }),
  ),
  "ann.search": defineOperator(
    { vector: "vector" },
    { candidates: "candidates" },
    async ({ input, limit, rank }) => ({
      candidates: limit((await rank("dense", undefined, undefined, input<Recall>("vector"))).hits),
    }),
  ),
  "lexical.search": defineOperator(
    { text: "text" },
    { candidates: "candidates" },
    lexicalCandidates("text"),
  ),
  "context.recall": defineOperator(
    { signals: "text" },
    { candidates: "candidates" },
    lexicalCandidates("signals"),
  ),
  "concept.direct": defineOperator(
    { observation: "observation" },
    { candidates: "candidates" },
    async ({ program, limit, rank }) => ({
      candidates: limit(directConceptCandidates(program.data, await rank("tagmemo"))),
    }),
  ),
  "candidates.union": defineOperator(
    { sets: ["candidates"] },
    { candidates: "candidates" },
    ({ candidatesFrom, limit }) => ({ candidates: limit(union(candidatesFrom("sets"))) }),
  ),
  "vcp.calibrate": defineOperator(
    { observation: "observation", candidates: "candidates" },
    { pool: "pool" },
    ({ input }) => ({ pool: input<Ranking>("candidates") }),
  ),
  "river.readout": defineOperator(
    { observation: "observation", pool: "pool" },
    { ranked: "ranked" },
    rankedReadout("rivermemo", "pool"),
  ),
  "dtsc.readout": defineOperator(
    { observation: "observation", candidates: "candidates" },
    { ranked: "ranked" },
    rankedReadout("dtsc", "candidates"),
  ),
  "rank.from_lane": defineOperator(
    { candidates: "candidates" },
    { ranked: "ranked" },
    ({ node, input, limit }) => ({
      ranked: limit(rankFromLane(node, input<Ranking>("candidates"))),
    }),
  ),
  "rank.cosine": defineOperator(
    { candidates: "candidates", vector: "vector" },
    { ranked: "ranked" },
    async ({ input, limit, rank }) => ({
      ranked: limit(
        (await rank("dense", input<Ranking>("candidates"), undefined, input<Recall>("vector")))
          .hits,
      ),
    }),
  ),
  "rank.context": defineOperator(
    { ranked: "ranked", candidates: "candidates" },
    { ranked: "ranked" },
    ({ input, limit }) => ({
      ranked: limit(union([input<Ranking>("ranked"), input<Ranking>("candidates")])),
    }),
  ),
  "rank.fuse": defineOperator(
    { rankings: ["ranked"] },
    { ranked: "ranked" },
    async ({ node, program, read, limit }) => ({
      ranked: limit(await fuseRankedPorts(node, read, program.call)),
    }),
  ),
  "vcp.think": defineOperator(
    { observation: "observation", ranked: "ranked", stages: "stages" },
    { routes: "routes" },
    async ({ input, rank }) => ({
      routes:
        (
          await rank(
            "rivermemo",
            input<Ranking>("ranked"),
            undefined,
            undefined,
            input<CollectionQuery["thinking_stages"]>("stages"),
          )
        ).thinking ?? [],
    }),
  ),
  "passages.locate": defineOperator(
    { ranked: "ranked" },
    { passages: "passages" },
    async ({ program, input, limit }) => ({
      passages: await Promise.all(
        limit(input<Ranking>("ranked")).map(
          createLocalizer(program.deps.materials, program.input.text, program.call),
        ),
      ),
    }),
  ),
  "passages.evaluate": defineOperator(
    { passages: "passages" },
    { passages: "passages" },
    async ({ node, program, input }) => ({
      passages: await evaluatePassages(
        program.ranker(),
        input<Ranking>("passages"),
        program.input.text,
        node.parameters,
        program.call,
      ),
    }),
  ),
  "passages.select": defineOperator(
    { passages: "passages" },
    { selected: "selected" },
    async ({ input, program }) => ({
      selected: await deliverRanking(program, input<Ranking>("passages")),
    }),
  ),
  "delivery.read": defineOperator(
    { selected: "selected" },
    { evidence: "evidence" },
    ({ input }) => ({ evidence: input<Evidence>("selected") }),
  ),
};
type Operator = keyof typeof operators;
type Node = ProgramNode & { operator: Operator };
const roots: Record<string, Record<string, Port>> = {
  query: {
    raw_vector: "vector",
    contextual_signal: "signal",
    lexical: "text",
    context_lexical: "text",
    stages: "stages",
  },
  scope: { candidates: "candidates" },
};

function compile(program: WaveProgram): Node[] {
  const nodes = new Map<string, Node>();
  for (const node of program.nodes) {
    if (nodes.has(node.id) || Object.hasOwn(roots, node.id))
      invalid("duplicate or reserved program node", node.id);
    if (!Object.hasOwn(operators, node.operator))
      invalid("unknown program operator", node.operator);
    nodes.set(node.id, node as Node);
  }
  const ordered = new Set<Node>();
  const visiting = new Set<string>();
  function resolve(ref: Reference, expected: Port): void {
    const root = roots[ref.node];
    if (root) {
      if (root[ref.port] !== expected)
        invalid("program port type mismatch", ref.node + "." + ref.port);
      return;
    }
    const node = nodes.get(ref.node);
    if (!node) invalid("unknown program node", ref.node);
    const contract: Signature = operators[node.operator];
    if (contract.outputs[ref.port] !== expected)
      invalid("program port type mismatch", ref.node + "." + ref.port);
    visit(node);
  }
  function visit(node: Node) {
    if (ordered.has(node)) return;
    if (visiting.has(node.id)) invalid("program has a dependency cycle", node.id);
    visiting.add(node.id);
    const { inputs }: Signature = operators[node.operator];
    for (const input of Object.keys(node.inputs))
      if (!Object.hasOwn(inputs, input)) invalid("unknown program input", node.id + "." + input);
    for (const [input, type] of Object.entries(inputs)) {
      const ref = node.inputs[input];
      if (!ref || Array.isArray(ref) !== Array.isArray(type))
        invalid("missing or incompatible program input", node.id + "." + input);
      if (Array.isArray(ref)) for (const entry of ref) resolve(entry, (type as readonly [Port])[0]);
      else resolve(ref, type as Port);
    }
    visiting.delete(node.id);
    ordered.add(node);
  }
  resolve(program.outputs.evidence, "evidence");
  if (program.outputs.thinking) resolve(program.outputs.thinking, "routes");
  return [...ordered];
}

async function fixedRows(
  deps: QueryDependencies,
  data: CollectionData,
  input: CollectionQuery,
  call?: CallOptions,
): Promise<Ranking> {
  const provided = input.candidate_pool;
  if (!provided) invalid("fixed_set requires a candidate pool");
  if (provided.snapshot !== data.snapshot.id && provided.snapshot !== data.snapshot.identifier)
    invalid("candidate pool belongs to another snapshot", provided.snapshot);
  const allowed = new Set(
    scoped(data, input.candidate_filter, deps.timeDomains).map(({ key }) => key),
  );
  const result: Ranking = [];
  const seen = new Set<string>();
  for (const [index, { candidate: key, lanes }] of provided.entries.entries()) {
    if (seen.has(key)) invalid("duplicate candidate pool entry", key);
    seen.add(key);
    const candidate = lookup(data.candidates, key, "candidate");
    if (!allowed.has(key)) continue;
    const source = lookup(data.documents, candidate.content_document, "content document");
    const channels = Object.keys(lanes).length
      ? lanes
      : { provided: { score: 0, rank: index + 1 } };
    const lane = channels.provided ? "provided" : Object.keys(channels)[0]!;
    result.push({
      candidate: key,
      group: candidate.group,
      title: candidate.title,
      score: channels[lane]!.score,
      lane,
      channels,
      text: await deps.materials.text(candidate.selection, call),
      selection: candidate.selection,
      origins: source.origins,
    });
  }
  return result;
}

interface ProgramChoice {
  name: string;
  programSelection: "explicit" | "default";
}
const vectorPrograms = new Set(["dense", "tagmemo", "rivermemo", "hybrid", "dtsc", "research"]);

function deliverRanking({ deps, input, call, raw }: ProgramRun, hits: Ranking) {
  return raw ? { hits, groups: [] } : deliver(deps.materials, hits, input, call, deps.countTokens);
}

async function runFallback(
  { deps, data, input, call, raw }: ProgramRun,
  name: string,
): Promise<CollectionQueryResult> {
  const result = await collectionQuery(deps, data, { ...input, mode: "lexical" }, call, { raw });
  return {
    ...result,
    program: "text_only",
    programSelection: "fallback",
    fallbackFrom: name,
    unavailableCapabilities: ["vectors"],
  };
}

async function runFixedSet(run: ProgramRun, choice: ProgramChoice): Promise<CollectionQueryResult> {
  const { deps, data, input, call } = run;
  const rows = await fixedRows(deps, data, input, call);
  return {
    snapshot: data.snapshot,
    mode: input.mode ?? (data.space ? "dense" : "lexical"),
    query: input.text,
    program: choice.name,
    programSelection: choice.programSelection,
    ...(await deliverRanking(run, rows)),
  };
}

async function runBuiltIn(run: ProgramRun, choice: ProgramChoice): Promise<CollectionQueryResult> {
  const { deps, data, input, call, raw, memo } = run;
  const { name, programSelection } = choice;
  const builtin = name === "text_only" ? "lexical" : name === "research" ? "rivermemo" : name;
  const mode = builtin ? collectionMode.safeParse(builtin) : undefined;
  if (mode && !mode.success) invalid("unknown Wave program", name);
  const initial = await collectionQuery(
    deps,
    data,
    { ...input, ...(mode?.success && { mode: mode.data }) },
    call,
    { raw: raw || name === "research", vectors: memo },
  );
  const result = { ...initial, program: name, programSelection };
  if (name !== "research") return result;

  const dense = await collectionQuery(
    deps,
    data,
    { ...input, mode: "dense", thinking_stages: [] },
    call,
    { raw: true, vectors: memo },
  );
  const hits = await fuse([initial.hits, dense.hits], call);
  return { ...result, ...(await deliverRanking(run, hits)) };
}

export async function runProgram(
  deps: QueryDependencies,
  data: CollectionData,
  input: CollectionQuery,
  programs: WavePrograms,
  defaultProgram: string | undefined,
  ranker: ProgramModels,
  call?: CallOptions,
  raw = false,
  memo = new Map<string, Float32Array>(),
): Promise<CollectionQueryResult> {
  const explicit = input.program ?? input.mode;
  const name = explicit ?? defaultProgram ?? "dense";
  const choice: ProgramChoice = {
    name,
    programSelection: explicit === undefined ? "default" : "explicit",
  };
  const run = { deps, data, input, ranker, call, raw, memo };
  if (explicit === undefined && !data.space && vectorPrograms.has(name))
    return runFallback(run, name);
  if (name === "fixed_set") return runFixedSet(run, choice);
  const custom = name && Object.hasOwn(programs, name) ? programs[name] : undefined;
  return custom ? runGraph(run, choice, custom) : runBuiltIn(run, choice);
}

const keysOf = (rows: Ranking) => rows.map(({ candidate }) => candidate);

function graphRanker({ deps, data, input, call, memo }: ProgramRun) {
  const responses: CollectionQueryResult[] = [];
  const cache = new Map<string, Promise<CollectionQueryResult>>();
  const rank: Rank = (mode, scope, text = input.text, recall, stages = []) => {
    const ids = scope ? keysOf(scope) : undefined;
    const key = JSON.stringify([mode, ids, text, recall, stages]);
    const cached = cache.get(key);
    if (cached) return cached;
    const candidate_filter = ids
      ? intersect(input.candidate_filter, { candidate_keys: ids, times: [], include_unknown: true })
      : input.candidate_filter;
    const pending = collectionQuery(
      deps,
      data,
      {
        ...input,
        mode,
        text,
        include_trace: true,
        thinking_stages: stages,
        candidate_filter,
        ...(mode === "lexical" && { context: [], candidate_pool: undefined, vector: undefined }),
      },
      call,
      { raw: true, ...(recall && { recall }), vectors: memo },
    ).then((result) => {
      responses.push(result);
      return result;
    });
    cache.set(key, pending);
    return pending;
  };
  return { rank, responses };
}

function nodeLimit(node: Node): number | undefined {
  const limit = node.parameters.limit;
  if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) return limit;
}

function executeNode(node: Node, program: ProgramRun, rank: Rank, read: OperatorRun["read"]) {
  const limit = nodeLimit(node);
  return operators[node.operator].execute({
    node,
    program,
    rank,
    read,
    input: <T extends Value>(port: string) => read(node.inputs[port] as Reference) as T,
    candidatesFrom: (port) => (node.inputs[port] as Reference[]).map((ref) => read(ref) as Ranking),
    limit: (rows) => (limit === undefined ? rows : rows.slice(0, limit)),
  });
}

async function graphInputs({ deps, data, input, call }: ProgramRun) {
  const context = (await contextTexts(deps.materials, input.context, call))
    .filter(({ weight }) => weight > 0)
    .map(({ text }) => text)
    .join("\n\n");
  return new Map<string, Record<string, Value>>([
    [
      "query",
      {
        raw_vector: "original",
        contextual_signal: "query",
        lexical: input.text,
        context_lexical: context,
        stages: input.thinking_stages,
      },
    ],
    ["scope", { candidates: input.candidate_pool ? await fixedRows(deps, data, input, call) : [] }],
  ]);
}

function graphTrace(
  input: CollectionQuery,
  evidence: Evidence,
  responses: CollectionQueryResult[],
) {
  return {
    lanes: [...new Set(evidence.hits.flatMap(({ channels }) => Object.keys(channels)))],
    allowed: Math.max(0, ...responses.map((value) => value.trace?.allowed ?? 0)),
    recalled: new Set(responses.flatMap(({ hits }) => keysOf(hits))).size,
    fragments: input.context.map(({ key }) => key),
    core: input.core_concepts,
  };
}

async function runGraph(
  run: ProgramRun,
  choice: ProgramChoice,
  custom: WaveProgram,
): Promise<CollectionQueryResult> {
  const { data, input } = run;
  const graph = compile(custom);
  if (input.explore && !custom.outputs.thinking)
    invalid("program lacks a Thinking output", choice.name);
  const values = await graphInputs(run);
  const { rank, responses } = graphRanker(run);
  const read = (ref: Reference) => values.get(ref.node)![ref.port];
  for (const node of graph) values.set(node.id, await executeNode(node, run, rank, read));

  const evidence = read(custom.outputs.evidence) as Evidence;
  const thinking =
    custom.outputs.thinking && (read(custom.outputs.thinking) as CollectionQueryResult["thinking"]);
  return {
    snapshot: data.snapshot,
    mode: input.mode ?? (data.space ? "hybrid" : "lexical"),
    query: input.text,
    program: choice.name,
    programSelection: choice.programSelection,
    ...evidence,
    ...(thinking && { thinking }),
    ...(input.include_counterevidence && { counterevidence: unionAssociations(responses) }),
    ...(input.include_trace && { trace: graphTrace(input, evidence, responses) }),
  };
}

function directConceptCandidates(data: CollectionData, observed: CollectionQueryResult): Ranking {
  const energy = new Map(observed.trace?.concepts?.map(({ key, energy }) => [key, energy]));
  return observed.hits
    .flatMap((hit) => {
      const score = Math.max(
        0,
        ...lookup(data.candidates, hit.candidate, "candidate").concepts.map(
          (concept) => energy.get(concept) ?? 0,
        ),
      );
      return score > 0 ? [{ ...hit, score }] : [];
    })
    .sort((a, b) => b.score - a.score)
    .map((hit, index) => ({
      ...hit,
      lane: "concept",
      channels: { ...hit.channels, concept: { score: hit.score, rank: index + 1 } },
    }));
}

function rankFromLane(node: ProgramNode, rows: Ranking): Ranking {
  const requested = node.parameters.lane;
  if (typeof requested !== "string" || !requested)
    invalid("rank.from_lane requires a lane", node.id);
  const lane =
    requested === "query_knn"
      ? "dense"
      : requested === "denoised_field_knn"
        ? "enhanced"
        : requested;
  return rows
    .flatMap((hit) =>
      hit.channels[lane] ? [{ ...hit, score: hit.channels[lane]!.score, lane }] : [],
    )
    .sort((a, b) => a.channels[lane]!.rank - b.channels[lane]!.rank);
}

function fusionWeights(node: ProgramNode, count: number) {
  const value = node.parameters.weights;
  if (value === undefined) return undefined;
  const parsed = z.array(z.number().nonnegative()).length(count).safeParse(value);
  if (!parsed.success)
    invalid("rank.fuse weights require one nonnegative number per input", node.id);
  return parsed.data;
}

function fusionConstant(node: ProgramNode): number | undefined {
  const k = node.parameters.k;
  if (k === undefined) return;
  if (typeof k !== "number" || k <= 0) invalid("rank.fuse k must be positive", node.id);
  return k;
}

function fuseRankedPorts(node: ProgramNode, read: OperatorRun["read"], call?: CallOptions) {
  const refs = node.inputs.rankings as Reference[];
  const weights = fusionWeights(node, refs.length);
  const k = fusionConstant(node);
  const votes = new Map<string, { hits: Ranking; weight: number }>();
  for (const [index, ref] of refs.entries()) {
    const key = JSON.stringify(ref);
    if (!votes.has(key))
      votes.set(key, { hits: read(ref) as Ranking, weight: weights?.[index] ?? 1 });
  }
  const rows = [...votes.values()];
  return fuse(
    rows.map(({ hits }) => hits),
    call,
    "rrf",
    {
      weights: rows.map(({ weight }) => weight),
      ...(k === undefined ? {} : { k }),
    },
  );
}

function union(lists: Ranking[]): Ranking {
  const candidates = new Map<string, CollectionHit>();
  for (const list of lists) {
    for (const hit of list) {
      const earlier = candidates.get(hit.candidate);
      candidates.set(
        hit.candidate,
        earlier ? { ...earlier, channels: { ...hit.channels, ...earlier.channels } } : hit,
      );
    }
  }
  return [...candidates.values()];
}

function unionAssociations(values: CollectionQueryResult[]) {
  return [
    ...new Map(
      values.flatMap((value) => value.counterevidence ?? []).map((value) => [value.key, value]),
    ).values(),
  ];
}
