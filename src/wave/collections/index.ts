import type { Results } from "@themelios/content";
import {
  AppError,
  appError,
  parseValue,
  throwIfAborted,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { Models } from "@themelios/models";
import type { Database } from "@themelios/storage";
import { z } from "zod";
import { Embeddings, digest, embeddingProfile, type EmbeddingModels } from "../embeddings.js";
import { nativeRetrieval } from "../native.js";
import { graphInputs } from "./native.js";
import {
  collectionBuildInput,
  collectionCleanupInput,
  collectionInspectInput,
  collectionLookupInput,
  collectionMode,
  collectionNativeSettings,
  collectionQueryInput,
  collectionReadInput,
  collectionSegmentInput,
  type CollectionData,
} from "./contracts.js";
import {
  documentRoots,
  embeddingText,
  invalid,
  lookup,
  materialize,
  type CollectionMaterializer,
} from "./materialize.js";
import { contextTexts } from "./query.js";
import { Collections, summary } from "./store.js";
import { composeQuery } from "./expression.js";
import { runProgram, type WavePrograms } from "./program.js";
import { loadTokenizer, type TokenizerSource } from "./tokenizer.js";
import type { DomainProvider } from "./time.js";

export * from "./contracts.js";
export { collectionSchemaSql } from "./store.js";

interface Dependencies extends CollectionMaterializer {
  database: Database;
  results: Results;
  models: () => EmbeddingModels & Pick<Models, "rank" | "list" | "generate">;
  instanceId: string;
  writable: boolean;
  now?: () => string;
  programs?: () => WavePrograms;
  defaultProgram?: () => string | undefined;
  tokenizer?: () => TokenizerSource;
  timeDomains?: DomainProvider;
  nativeSettings?: () => z.output<typeof collectionNativeSettings> | undefined;
}

function chooseBinding(models: ReturnType<Dependencies["models"]>, input: string) {
  try {
    models.describe(input);
    return input;
  } catch (cause) {
    if (!(cause instanceof AppError) || cause.code !== "model.binding_not_found") throw cause;
    const matches = models
      .list()
      .filter(
        ({ binding }) =>
          binding.embeddingSpace?.id === input &&
          binding.embeddingSpace.purposes.includes("query") &&
          binding.embeddingSpace.purposes.includes("document"),
      );
    if (matches.length !== 1)
      invalid(
        matches.length
          ? "ambiguous embedding space; select a binding"
          : "unknown embedding binding or space",
        input,
      );
    return matches[0]!.name;
  }
}

function selectOrigins(document: CollectionData["documents"][number], selection: Selection) {
  return document.origins.length === 1 && document.origins[0]!.ref === selection.ref
    ? [selection]
    : document.origins;
}

function neighborhoodEdges(data: CollectionData, examined: string[]) {
  const edges = new Map<
    string,
    { source: string; target: string; supportingDocuments: string[] }
  >();
  const add = (source: string, target: string, document: string) => {
    if (source === target) return;
    if (examined.length && !examined.includes(source) && !examined.includes(target)) return;
    const key = JSON.stringify([source, target]);
    const existing = edges.get(key);
    if (existing) {
      if (!existing.supportingDocuments.includes(document))
        existing.supportingDocuments.push(document);
    } else edges.set(key, { source, target, supportingDocuments: [document] });
  };
  for (const sequence of data.source_sequences) {
    if (!sequence.ordered) continue;
    for (const [i, source] of sequence.concepts.slice(0, -1).entries())
      add(source, sequence.concepts[i + 1]!, sequence.document);
  }
  for (const item of data.associations) {
    if (item.polarity !== "positive" || !item.strength || !item.confidence) continue;
    for (const source of lookup(data.support_groups, item.support_group, "support group")
      .required_sources) {
      add(item.source, item.target, source);
      if (!item.directed) add(item.target, item.source, source);
    }
  }
  return edges;
}

function inspect(data: CollectionData, current: boolean, examined: string[]) {
  for (const key of examined) lookup(data.concepts, key, "concept");
  const rootsByDocument = documentRoots(data.documents);
  const edges = neighborhoodEdges(data, examined);
  const touched = new Set([
    ...examined,
    ...[...edges.values()].flatMap(({ source, target }) => [source, target]),
  ]);
  const concepts = data.concepts
    .filter(({ key }) => !examined.length || touched.has(key))
    .map(({ key, label }) => ({
      key,
      label,
      candidates: data.candidates
        .filter(({ concepts }) => concepts.includes(key))
        .map((candidate) => candidate.key),
      roots: [
        ...new Set(
          data.source_sequences
            .filter(({ concepts }) => concepts.includes(key))
            .flatMap(({ document }) => rootsByDocument.get(document)!),
        ),
      ],
    }));
  return {
    ...summary(data, current),
    capabilities: data.space ? [...collectionMode.options] : ["lexical" as const],
    concepts,
    edges: [...edges.values()],
    associations: data.associations.filter(
      ({ source, target }) =>
        !examined.length || examined.includes(source) || examined.includes(target),
    ),
  };
}

/** Builds and queries independent, immutable collections without altering manuscripts. */
export function createWaveCollections(dependencies: Dependencies) {
  const { database, results, materials, models, instanceId, writable, now } = dependencies;
  const store = new Collections(database, results, instanceId);
  const embeddings = new Embeddings(database, materials, writable, results);
  return {
    async build(raw: z.input<typeof collectionBuildInput>, call?: CallOptions) {
      database.requireWritable("wave.collection.build");
      const { manifest, files, model } = parseValue(collectionBuildInput, raw, "input.invalid");
      if (model && manifest.space && model !== manifest.space) {
        const bound = embeddingProfile(models(), model);
        if (bound.id !== manifest.space)
          invalid("build binding and manifest space differ", manifest.space);
      }
      const requested = model ?? manifest.space;
      const binding = requested ? chooseBinding(models(), requested) : undefined;
      const space = binding ? { ...embeddingProfile(models(), binding), model: binding } : null;
      const temporary: Selection[] = [];
      try {
        const { documents, candidates, contents, rootCount } = await materialize(
          dependencies,
          manifest,
          files,
          (selection) => temporary.push(selection),
          call,
        );
        const buildConfig = dependencies.nativeSettings?.()?.build;
        if (space) {
          const native = await nativeRetrieval();
          const texts = await Promise.all(
            candidates.map(async (candidate) =>
              embeddingText(candidate, await materials.text(candidate.selection, call)),
            ),
          );
          texts.push(
            ...manifest.concepts.map(({ label, description, aliases }) =>
              [label, description, ...aliases].join("\n"),
            ),
          );
          const { values, dimension } = await embeddings.documents(
            models(),
            space.model,
            space,
            texts,
            call,
          );
          const graph = graphInputs(
            {
              documents,
              candidates,
              concepts: manifest.concepts,
              associations: manifest.associations,
              support_groups: manifest.support_groups,
              source_sequences: manifest.source_sequences,
            },
            candidates,
            values,
            dimension,
          );
          const run = call?.signal ? { signal: call.signal } : {};
          const relation = await native.createModel(graph.model, {
            ...run,
            ...(buildConfig && { config: buildConfig }),
          });
          await relation.bindCandidates(graph.candidates, run);
        }
        throwIfAborted(call?.signal);
        const id = digest(
          JSON.stringify([manifest, [...contents], space?.fingerprint ?? null, buildConfig]),
        );
        const data: CollectionData = {
          snapshot: { id, instanceId, identifier: "wav(" + id.slice(0, 24) + ")" },
          collection: manifest.name,
          space,
          createdAt: now?.() ?? new Date().toISOString(),
          documents,
          candidates,
          concepts: manifest.concepts,
          associations: manifest.associations,
          groups: manifest.groups,
          ...(buildConfig && { buildConfig }),
          support_groups: manifest.support_groups,
          source_sequences: manifest.source_sequences,
          statistics: {
            documents: documents.length,
            candidates: candidates.length,
            concepts: manifest.concepts.length,
            sourceRoots: rootCount,
          },
        };
        return await store.publish(data, call);
      } finally {
        for (const { ref } of temporary) materials.release(ref);
      }
    },
    query(raw: z.input<typeof collectionQueryInput>, call?: CallOptions) {
      const parsed = parseValue(collectionQueryInput, raw, "input.invalid");
      const { observe, river, dtsc, thinking } = dependencies.nativeSettings?.() ?? {};
      const input = { ...parsed, native: { observe, river, dtsc, thinking, ...parsed.native } };
      return store.withSnapshot(
        input.snapshot,
        async (data) => {
          const tokenizer =
            input.delivery_budget?.unit === "tokens" ? dependencies.tokenizer?.() : undefined;
          const countTokens = tokenizer ? await loadTokenizer(tokenizer) : undefined;
          const query = {
            materials,
            embeddings,
            models,
            ...(countTokens && { countTokens }),
            ...(dependencies.timeDomains && { timeDomains: dependencies.timeDomains }),
          };
          const programs = dependencies.programs?.() ?? {};
          const defaultProgram = dependencies.defaultProgram?.();
          const memo = new Map<string, Float32Array>();
          if (
            input.expression ||
            input.aspects.length ||
            input.prefer.length ||
            input.avoid.length ||
            input.sort
          ) {
            return composeQuery(
              query,
              data,
              input,
              (branch, options) =>
                runProgram(
                  query,
                  data,
                  branch,
                  programs,
                  defaultProgram,
                  models,
                  options,
                  true,
                  memo,
                ),
              call,
            );
          }
          return runProgram(query, data, input, programs, defaultProgram, models, call);
        },
        call,
      );
    },
    read(raw: z.input<typeof collectionReadInput>, call?: CallOptions) {
      const input = parseValue(collectionReadInput, raw, "input.invalid");
      return store.withSnapshot(
        input.snapshot,
        async (data) => {
          const candidate = lookup(data.candidates, input.candidate, "candidate");
          const document = lookup(data.documents, candidate.content_document, "content document");
          const origins = selectOrigins(document, candidate.selection);
          const roots = input.sources
            ? new Set(documentRoots(data.documents).get(document.key))
            : undefined;
          const sources =
            roots &&
            [...roots].map((key) => ({
              key,
              origins: data.documents
                .filter((source) => !source.parents.length && (source.group ?? source.key) === key)
                .flatMap((source) => source.origins),
            }));
          return {
            snapshot: data.snapshot,
            candidate,
            origins,
            text: await materials.text(candidate.selection, call),
            ...(sources && { sources }),
          };
        },
        call,
      );
    },
    inspect(raw: z.input<typeof collectionInspectInput>, call?: CallOptions) {
      const input = parseValue(collectionInspectInput, raw, "input.invalid");
      return store.withSnapshot(
        input.snapshot,
        (data, current) => inspect(data, current, input.concepts),
        call,
      );
    },
    current(raw: z.input<typeof collectionLookupInput>, call?: CallOptions) {
      const { snapshot } = parseValue(collectionLookupInput, raw, "input.invalid");
      return store.withSnapshot(snapshot, summary, call);
    },
    status(_input: Record<string, never>, call?: CallOptions) {
      return store.list(call);
    },
    cleanup(raw: z.input<typeof collectionCleanupInput>, call?: CallOptions) {
      database.requireWritable("wave.collection.cleanup");
      const { keepRecent, retain } = parseValue(collectionCleanupInput, raw, "input.invalid");
      return store.cleanup(keepRecent, retain, call);
    },
    segment(raw: z.input<typeof collectionSegmentInput>, call?: CallOptions) {
      const input = parseValue(collectionSegmentInput, raw, "input.invalid");
      return store.withSnapshot(
        input.snapshot,
        async (data) => {
          if (!data.space) throw appError("nous.wave_space_invalid");
          const space = data.space;
          const client = models();
          const profile = embeddingProfile(client, space.model);
          if (profile.fingerprint !== space.fingerprint) throw appError("nous.wave_space_changed");
          const fragments = await contextTexts(materials, input.fragments, call);
          const { values, dimension } = await embeddings.documents(
            client,
            space.model,
            profile,
            fragments.map(({ text }) => text),
            call,
          );
          const vectors = fragments.map((_, index) =>
            values.subarray(index * dimension, (index + 1) * dimension),
          );
          const native = await nativeRetrieval();
          const config = input.config ?? dependencies.nativeSettings?.()?.segment;
          const segments = await native.segmentVectors(vectors, {
            ...(call?.signal && { signal: call.signal }),
            ...(config && { config }),
          });
          return {
            snapshot: data.snapshot,
            dimensions: dimension,
            segments: segments.map(({ start, end }) => ({
              start,
              end,
              fragments: fragments.slice(start, end).map(({ key }) => key),
            })),
          };
        },
        call,
      );
    },
  };
}

export type WaveCollections = ReturnType<typeof createWaveCollections>;
