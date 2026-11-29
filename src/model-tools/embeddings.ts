import type { Materials, Results } from "@themelios/content";
import {
  appError,
  artifactRefSchema,
  parseValue,
  selectionSchema,
  type CallOptions,
} from "@themelios/core";
import type { Models } from "@themelios/models";
import type { Execution } from "@themelios/runtime";
import type { Database } from "@themelios/storage";
import { z } from "zod";
import type { MediaTools } from "../media-tools/index.js";
import {
  Embeddings,
  configuredEmbeddingSpace,
  type EmbeddingInput,
  type EmbeddingPurpose,
} from "../wave/embeddings.js";
import { toolSourceSchema, type ToolSource } from "./contracts.js";

const text = z.string().min(1);
const purpose = z.enum(["document", "query"]);
const spaceSchema = z.strictObject({
  id: text,
  dimensions: z.int().positive(),
  metric: z.enum(["dot", "cosine", "euclidean"]),
  normalization: z.enum(["none", "l2"]),
  purposes: z.array(purpose).readonly(),
  fingerprint: text,
});
const vectorRefSchema = z.strictObject({
  artifact: artifactRefSchema,
  index: z.int().nonnegative(),
  purpose,
  space: text,
  dimensions: z.int().positive(),
  fingerprint: text,
});
const run = z.strictObject({
  model: text.optional(),
  space: text.optional(),
  purpose,
  sources: z.array(toolSourceSchema).min(1),
});
export const embeddingRequests = {
  run,
  probe: z.strictObject({
    model: text,
    purpose: purpose.optional(),
    sources: z.array(toolSourceSchema).optional(),
  }),
  inspect: z.strictObject({ ref: vectorRefSchema }),
};
export const embeddingOutcomeSchema = z.strictObject({
  model: text,
  space: spaceSchema,
  purpose,
  rows: z.array(vectorRefSchema),
  results: z.array(artifactRefSchema),
  origins: z.array(selectionSchema.nullable()),
});
export const embeddingProbeOutcomeSchema = z.strictObject({
  model: text,
  space: spaceSchema,
  purpose,
  rows: z.int().positive(),
  elapsedMs: z.number().nonnegative(),
});
export const vectorReadOutcomeSchema = z.strictObject({
  ref: vectorRefSchema,
  vector: z.array(z.number()),
});

interface EmbeddingToolsDependencies {
  database: Database;
  materials: Materials;
  results: Results;
  models: () => Models;
  execution: Execution;
  mediaTools: Pick<MediaTools, "prepareText">;
  writable: boolean;
}

function binding(
  client: Models,
  selection: { model?: string | undefined; space?: string | undefined; purpose: EmbeddingPurpose },
) {
  if (selection.model) {
    const selected = configuredEmbeddingSpace(client, selection.model, selection.purpose);
    if (selection.space && selection.space !== selected.id)
      throw appError("embedding.space_mismatch", {
        details: { model: selection.model, space: selection.space, actual: selected.id },
      });
    return selection.model;
  }
  const matches = client
    .list()
    .filter(
      ({ binding }) =>
        binding.embeddingSpace?.purposes.includes(selection.purpose) &&
        (selection.space === undefined || binding.embeddingSpace.id === selection.space),
    );
  if (matches.length !== 1)
    throw appError(matches.length ? "embedding.space_ambiguous" : "embedding.space_not_found", {
      details: {
        space: selection.space ?? null,
        purpose: selection.purpose,
        models: matches.map(({ name }) => name),
      },
    });
  return matches[0]!.name;
}

export function createEmbeddingTools({
  database,
  results,
  materials,
  models,
  execution,
  mediaTools,
  writable,
}: EmbeddingToolsDependencies) {
  const store = new Embeddings(database, materials, writable, results);

  async function inputs(
    sources: readonly ToolSource[],
    call?: CallOptions,
  ): Promise<EmbeddingInput[]> {
    return Promise.all(
      sources.map(async (input) => {
        if ("text" in input) return { text: input.text };
        const source = {
          ref: materials.resolve(input.artifact),
          ...(input.range && { range: input.range }),
        };
        const prepared = await mediaTools.prepareText([source], call);
        if (prepared.length !== 1)
          throw appError("embedding.text_required", { details: { artifact: source.ref } });
        const delivered = prepared[0]!.text;
        return { source, delivered, text: await materials.text(delivered, call) };
      }),
    );
  }

  function ensure(raw: z.input<typeof run>, options?: CallOptions) {
    const input = parseValue(run, raw, "input.invalid");
    return execution.run(
      "embedding.ensure",
      async (signal) => {
        const call = { ...options, signal };
        const client = models();
        const model = binding(client, input);
        const selected = await inputs(input.sources, call);
        const value = await store.ensure(client, model, selected, input.purpose, call);
        return { ...value, origins: selected.map(({ source }) => source ?? null) };
      },
      options,
    );
  }

  return {
    ensure,
    probe(raw: z.input<typeof embeddingRequests.probe>, options?: CallOptions) {
      const input = parseValue(embeddingRequests.probe, raw, "input.invalid");
      return execution.run(
        "embedding.probe",
        async (signal) => {
          const call = { ...options, signal };
          const client = models();
          const configured = configuredEmbeddingSpace(client, input.model);
          const purpose = input.purpose ?? configured.purposes[0];
          if (!purpose)
            throw appError("embedding.space_invalid", { details: { model: input.model } });
          const selected = await inputs(
            input.sources?.length
              ? input.sources
              : [
                  { text: "An archive opens on Tuesday." },
                  { text: "A library is open to readers." },
                ],
            call,
          );
          const start = performance.now();
          const outcome = await client.embed(
            {
              model: input.model,
              purpose,
              inputs: selected.map(({ text }) => [{ kind: "text", text }]),
            },
            call,
          );
          return {
            model: input.model,
            space: configured,
            purpose,
            rows: outcome.vectors.length,
            elapsedMs: performance.now() - start,
          };
        },
        options,
      );
    },
    inspect(raw: z.input<typeof embeddingRequests.inspect>, options?: CallOptions) {
      const { ref } = parseValue(embeddingRequests.inspect, raw, "input.invalid");
      return execution.run(
        "embedding.inspect",
        async (signal) => ({
          ref,
          vector: Array.from(await store.readVector(ref, { ...options, signal })),
        }),
        options,
      );
    },
  };
}

export type EmbeddingTools = ReturnType<typeof createEmbeddingTools>;
