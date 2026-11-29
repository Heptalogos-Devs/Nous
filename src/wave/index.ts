import type { Materials, Results } from "@themelios/content";
import {
  appError,
  parseValue,
  selectionRangeKey,
  throwIfAborted,
  type CallOptions,
} from "@themelios/core";
import type { Database } from "@themelios/storage";
import type { LexicalSearch } from "../lexical/search.js";
import type { Manuscripts, RevisionSummary } from "../manuscripts/index.js";
import type { WorkQueryContext } from "../work/contracts.js";
import {
  waveEvidenceRefInput,
  waveFollowInput,
  waveQueryInput,
  waveRefreshInput,
  type WaveCapture,
  type WaveEvidence,
  type WaveFollowResult,
  type WaveHit,
  type WaveQueryInput,
  type WaveQueryResult,
  type WaveRefreshInput,
} from "./contracts.js";
import { resolveContext } from "./context.js";
import {
  Embeddings,
  digest,
  embeddingProfile,
  vectorSchemaSql,
  type EmbeddingModels,
} from "./embeddings.js";
import { Evidence, evidenceSchemaSql } from "./evidence.js";
import { nativeRetrieval } from "./native.js";
import { boundDeliveries, excerpt, passages, type Passage } from "./passages.js";
import { CorpusTopology, type AnnotationReader } from "./topology.js";
import { contextTexts } from "./collections/query.js";
import type { DomainProvider } from "./collections/time.js";
import { manuscriptScope } from "./scope.js";
import { queryDirection } from "./weighted-query.js";

export * from "./contracts.js";
export { waveLocales } from "./locales.js";
export const waveSchemaSql = [vectorSchemaSql, evidenceSchemaSql].join("\n");

const defaultLimit = 10;
const rowId = (index: number) => BigInt(index + 1);

interface WaveContext {
  database: Database;
  materials: Materials;
  results: Results;
  models: () => EmbeddingModels;
  manuscripts: Pick<Manuscripts, "captureIndex" | "describeRevisions">;
  lexical: Pick<LexicalSearch, "searchCaptured" | "refreshCaptured">;
  annotations?: AnnotationReader;
  timeDomains?: DomainProvider;
  writable: boolean;
}

function fromPassage(passage: Passage, score: number): WaveHit {
  const {
    record: { revision, title },
    selection,
    text,
  } = passage;
  return {
    revision,
    title,
    score,
    channels: { semantic: score },
    bases: { semantic: selection },
    selection,
    passage: { selection, text },
  };
}

function cueText({ label, description }: { label: string; description: string }) {
  return label + "\n" + description;
}

/** Queries an exact manuscript capture and owns immutable copies of selected evidence. */
export function createWave({
  database,
  materials,
  results,
  models,
  manuscripts,
  lexical,
  annotations,
  timeDomains,
  writable,
}: WaveContext) {
  const embeddings = new Embeddings(database, materials, writable, results);
  const evidence = new Evidence(database, materials, results);

  type Request = ReturnType<typeof waveQueryInput.parse>;
  type ResultWriter = (
    hits: WaveHit[],
    scoreKind: WaveQueryResult["scoreKind"],
    embedding?: WaveCapture["embedding"],
    annotationRefs?: WaveCapture["annotations"],
    dtsc?: WaveQueryResult["dtsc"],
    paths?: number,
  ) => { view: WaveQueryResult; capture: WaveCapture };

  async function readCapture(
    input: Request,
    work: WorkQueryContext | undefined,
    options?: CallOptions,
  ) {
    const { snapshot, namespace, includeReview, includeExploration } = input;
    if (snapshot !== undefined) {
      if (includeReview !== undefined || includeExploration !== undefined) {
        throw appError("nous.wave_collection_invalid", {
          details: { reason: "eligibility is fixed by the saved snapshot" },
        });
      }
      const { capture: frozen } = await evidence.snapshot(snapshot, options);
      return {
        frozen,
        captured: {
          namespace: frozen.namespace,
          records: manuscripts.describeRevisions(frozen.namespace.ref, frozen.revisions),
        },
      };
    }
    const captured = manuscripts.captureIndex({
      namespace: namespace ?? work?.namespace,
      includeReview,
    });
    const records = includeExploration
      ? captured.records
      : captured.records.filter(({ purpose }) => purpose !== "exploration");
    return { captured: { ...captured, records }, frozen: undefined };
  }

  async function prepareWaveQuery(
    input: Request,
    work: WorkQueryContext | undefined,
    options?: CallOptions,
  ) {
    const { frozen, captured } = await readCapture(input, work, options);
    const scope = captured.namespace;
    const considered = manuscriptScope(captured.records, input.filter, timeDomains);
    const context = await resolveContext(materials, work, scope.ref, options);
    const fragments = (await contextTexts(materials, input.contextFragments, options))
      .filter(({ weight }) => weight > 0)
      .map(({ key, role, sequence, text, weight, selections }) => ({
        key,
        role,
        sequence,
        text,
        weight,
        selections,
      }));
    const contextual = [...(context?.texts ?? []), ...fragments.map(({ text }) => text)];
    const records = new Map(captured.records.map((record) => [record.revision.id, record]));
    return { input, scope, frozen, captured, considered, context, fragments, contextual, records };
  }

  type PreparedQuery = Awaited<ReturnType<typeof prepareWaveQuery>>;

  function resultWriter(query: PreparedQuery): ResultWriter {
    const { input, scope, captured, considered, context, fragments, records, frozen } = query;
    const { text, purpose, mode, explain, coreConcepts } = input;
    return (
      hits,
      scoreKind,
      embedding = frozen?.embedding,
      annotationRefs = frozen?.annotations,
      dtsc,
      paths = 0,
    ) => {
      const capture: WaveCapture = {
        namespace: scope,
        revisions: captured.records.map(({ revision }) => revision),
        ...(embedding && { embedding }),
        ...(annotationRefs && { annotations: annotationRefs }),
      };
      const ref =
        "wave:" +
        digest(
          JSON.stringify([
            scope.ref.instanceId,
            scope.ref.id,
            scope.generation,
            embedding?.space.fingerprint,
            [...records.keys()],
            annotationRefs?.map(({ id }) => id),
          ]),
        );
      const view: WaveQueryResult = {
        namespace: scope,
        snapshot: ref,
        query: text,
        mode,
        scoreKind,
        ...(purpose && { purpose }),
        ...(context && { context: context.context }),
        ...(fragments.length && { fragments }),
        ...(embedding && { model: embedding.model, space: embedding.space }),
        ...(dtsc && { dtsc }),
        ...(explain && { trace: { considered: considered.length, paths, core: coreConcepts } }),
        hits: boundDeliveries(hits),
      };
      return { view, capture };
    };
  }

  async function literalRanking(query: PreparedQuery, options?: CallOptions) {
    const { input, considered, contextual, scope, records } = query;
    const {
      text,
      limit = defaultLimit,
      mode,
      snapshot,
      filter,
      includeReview,
      includeExploration,
      coreConcepts,
      cues,
    } = input;
    const hints = [...contextual, ...coreConcepts, ...cues.map(({ label }) => label)];
    const snapshotKey =
      snapshot || filter || includeReview || includeExploration
        ? digest(JSON.stringify([snapshot, considered.map(({ revision }) => revision.id)]))
        : undefined;
    const result = await lexical.searchCaptured(
      { text, limit: mode === "hybrid" ? Math.min(100, limit * 4) : limit },
      { namespace: scope, records: considered },
      options,
      { ...(hints.length && { context: hints }), ...(snapshotKey && { snapshotKey }) },
    );
    return lexicallyRanked(result, records, materials, options);
  }

  function resolveEmbedding(query: PreparedQuery) {
    const { input, frozen } = query;
    const client = models();
    const model = input.model ?? frozen?.embedding?.model;
    if (!model) throw appError("nous.wave_space_invalid");
    const space = embeddingProfile(client, model);
    if (frozen?.embedding && space.fingerprint !== frozen.embedding.space.fingerprint) {
      throw appError("nous.wave_space_changed", { details: { model, snapshot: input.snapshot! } });
    }
    return { client, embedding: { model, space } };
  }

  type BoundEmbedding = ReturnType<typeof resolveEmbedding>;
  type Readout = "river" | "tagMemo" | "dtsc";

  async function topologicalRanking(
    query: PreparedQuery,
    bound: BoundEmbedding,
    readout: Readout,
    finish: ResultWriter,
    options?: CallOptions,
  ) {
    const { captured, frozen, considered, fragments, context, contextual, input } = query;
    const { text, coreConcepts, cues, limit = defaultLimit } = input;
    const { client, embedding } = bound;
    const { model, space } = embedding;
    const requirePath = input.mode === "topology";
    const annotationData = await captureAnnotations(
      annotations,
      captured,
      frozen,
      options,
      requirePath,
    );
    const topology = new CorpusTopology(captured.records, annotationData, requirePath);
    const candidates = await preparePassages(materials, considered, topology, options);
    const kind = readout === "tagMemo" ? "tagmemo" : readout;
    const core = topology.core(coreConcepts);
    const annotationRefs = annotationData.map(({ ref }) => ref);
    const native = await nativeRetrieval();
    if (!candidates.length) return finish([], kind, embedding, annotationRefs);
    const matrix = await embeddings.documents(
      client,
      model,
      space,
      [
        ...candidates.map(({ embeddingText }) => embeddingText),
        ...topology.embeddingTexts,
        ...cues.map(cueText),
      ],
      options,
    );
    const base = [text, ...(context?.texts ?? [])].join("\n\n");
    const direction = await queryDirection(
      native,
      embeddings,
      client,
      model,
      base,
      fragments,
      options,
    );
    const queryText = [text, ...contextual].join("\n\n");
    const ranked = await topology.rank(
      native,
      candidates,
      { ...matrix, direction },
      queryText,
      readout,
      core,
      cues,
      options,
    );
    return finish(
      ranked.hits.slice(0, limit),
      kind,
      embedding,
      annotationRefs,
      ranked.dtsc,
      topology.pathCount,
    );
  }

  async function cosineRanking(query: PreparedQuery, bound: BoundEmbedding, options?: CallOptions) {
    const { input, considered, context, fragments } = query;
    const {
      client,
      embedding: { model, space },
    } = bound;
    const candidates = await preparePassages(materials, considered, undefined, options);
    if (!candidates.length) return [];
    const native = await nativeRetrieval();
    const { values, dimension } = await embeddings.documents(
      client,
      model,
      space,
      candidates.map((candidate) => candidate.embeddingText),
      options,
    );
    const base = [
      input.text,
      ...(context?.texts ?? []),
      ...input.coreConcepts,
      ...input.cues.map(cueText),
    ].join("\n\n");
    const direction = await queryDirection(
      native,
      embeddings,
      client,
      model,
      base,
      fragments,
      options,
    );
    const scores = await native.cosineScores(
      direction,
      { ids: candidates.map((_, index) => rowId(index)), values, dimension },
      options?.signal ? { signal: options.signal } : {},
    );
    const seen = new Set<string>();
    return scores.flatMap(({ id, value }) => {
      const candidate = candidates[Number(id) - 1]!;
      const key = candidate.record.revision.id;
      if (seen.has(key)) return [];
      seen.add(key);
      return [fromPassage(candidate, value)];
    });
  }

  async function hybridRanking(query: PreparedQuery, semantic: WaveHit[], options?: CallOptions) {
    const native = await nativeRetrieval();
    const literal = await literalRanking(query, options);
    const rows = new Map(
      query.captured.records.map(({ revision }, index) => [revision.id, rowId(index)]),
    );
    const combined = new Map<bigint, WaveHit>();
    const list = (hits: WaveHit[]) =>
      hits.map((hit) => {
        const id = rows.get(hit.revision.id)!;
        const existing = combined.get(id);
        combined.set(
          id,
          existing
            ? {
                ...existing,
                channels: { ...existing.channels, ...hit.channels },
                bases: { ...existing.bases, ...hit.bases },
              }
            : hit,
        );
        return id;
      });
    const fusion = await native.reciprocalRankFusion(
      [
        { ids: list(literal), weight: 1 },
        { ids: list(semantic), weight: 1 },
      ],
      {
        ...(options?.signal && { signal: options.signal }),
        limit: query.input.limit ?? defaultLimit,
      },
    );
    return fusion.map(({ id, value }) => ({ ...combined.get(id)!, score: value }));
  }

  async function compute(raw: WaveQueryInput, options?: CallOptions, work?: WorkQueryContext) {
    const input = parseValue(waveQueryInput, raw, "input.invalid");
    throwIfAborted(options?.signal);
    const query = await prepareWaveQuery(input, work, options);
    const finish = resultWriter(query);
    if (input.mode === "lexical") return finish(await literalRanking(query, options), "bm25");
    const bound = resolveEmbedding(query);
    const readouts: Partial<Record<WaveQueryResult["mode"], Readout>> = {
      topology: "river",
      rivermemo: "river",
      tagmemo: "tagMemo",
      dtsc: "dtsc",
    };
    const readout = readouts[input.mode];
    if (readout) return topologicalRanking(query, bound, readout, finish, options);
    const semantic = await cosineRanking(query, bound, options);
    if (input.mode === "hybrid")
      return finish(await hybridRanking(query, semantic, options), "rrf", bound.embedding);
    return finish(semantic.slice(0, input.limit ?? defaultLimit), "cosine", bound.embedding);
  }

  async function readEvidence(raw: { ref: string }, options?: CallOptions): Promise<WaveEvidence> {
    const { ref: identifier } = parseValue(waveEvidenceRefInput, raw, "input.invalid");
    return evidence.read(identifier, options);
  }

  return {
    async query(
      input: WaveQueryInput,
      options?: CallOptions,
      context?: WorkQueryContext,
    ): Promise<WaveQueryResult> {
      return (await compute(input, options, context)).view;
    },
    async saveEvidence(
      input: WaveQueryInput,
      options?: CallOptions,
      context?: WorkQueryContext,
    ): Promise<WaveEvidence> {
      database.requireWritable("wave.evidence.save");
      const { view, capture } = await compute(input, options, context);
      return evidence.save(view, capture, options);
    },
    async refresh(input: WaveRefreshInput = {}, options?: CallOptions) {
      const { namespace, model } = parseValue(waveRefreshInput, input, "input.invalid");
      throwIfAborted(options?.signal);
      const captured = manuscripts.captureIndex({ namespace });
      await lexical.refreshCaptured(captured, options);
      const result = {
        namespace: captured.namespace,
        records: captured.records.length,
        embedded: 0,
      };
      if (model === undefined) return result;
      database.requireWritable("wave.refresh");
      const client = models();
      const space = embeddingProfile(client, model);
      const candidates = await preparePassages(materials, captured.records, undefined, options);
      await embeddings.documents(
        client,
        model,
        space,
        candidates.map(({ embeddingText }) => embeddingText),
        options,
      );
      return { ...result, embedded: candidates.length };
    },
    readEvidence,
    async followEvidence(
      raw: { ref: string; rank: number },
      options?: CallOptions,
    ): Promise<WaveFollowResult> {
      const { ref, rank } = parseValue(waveFollowInput, raw, "input.invalid");
      const evidence = await readEvidence({ ref }, options);
      const hit = evidence.view.hits[rank - 1];
      if (!hit)
        throw appError("nous.wave_evidence_rank_missing", { details: { ref: evidence.ref, rank } });
      const text = await materials.text(hit.selection, options);
      return {
        ref: evidence.ref,
        rank,
        revision: hit.revision,
        passage: { text, selection: hit.selection },
      };
    },
  };
}

export type Wave = ReturnType<typeof createWave>;

async function preparePassages(
  materials: Materials,
  records: RevisionSummary[],
  topology: CorpusTopology | undefined,
  options?: CallOptions,
) {
  const result: Passage[] = [];
  for (const record of records) {
    const covered = new Set<string>();
    const append = (passage: Passage) => {
      const key = selectionRangeKey(passage.selection.range);
      if (covered.has(key)) return;
      covered.add(key);
      result.push(passage);
    };
    for await (const passage of passages(materials, record, options)) append(passage);
    if (topology) {
      for await (const passage of topology.passages(materials, record, options)) append(passage);
    }
  }
  return result;
}

async function captureAnnotations(
  annotations: AnnotationReader | undefined,
  captured: ReturnType<Manuscripts["captureIndex"]>,
  frozen: WaveCapture | undefined,
  options?: CallOptions,
  requirePath = true,
) {
  if (!annotations) {
    if (requirePath) throw appError("nous.wave_topology_missing");
    return [];
  }
  if (frozen) {
    if (!frozen.annotations?.length) {
      if (requirePath) throw appError("nous.wave_snapshot_topology_missing");
      return [];
    }
    const items = [];
    for (const target of frozen.annotations) {
      throwIfAborted(options?.signal);
      items.push(await annotations.read({ target, namespace: frozen.namespace.ref }));
    }
    return items;
  }
  const { namespace, records } = captured;
  const { annotations: items } = await annotations.capture({
    namespace: namespace.ref,
    expectedGeneration: namespace.generation,
    revisions: records.map(({ revision }) => revision),
  });
  return items;
}

async function lexicallyRanked(
  result: Awaited<ReturnType<LexicalSearch["searchCaptured"]>>,
  records: Map<string, RevisionSummary>,
  materials: Materials,
  options?: CallOptions,
): Promise<WaveHit[]> {
  const hits: WaveHit[] = [];
  for (const { revision, title, score, passage } of result.hits) {
    const selected =
      passage ?? (await excerpt(materials, { ref: records.get(revision.id)!.bodyRef }, options));
    hits.push({
      revision,
      title,
      score,
      channels: { lexical: score },
      bases: { lexical: { ref: records.get(revision.id)!.bodyRef } },
      selection: selected.selection,
      passage: selected,
    });
  }
  return hits;
}
