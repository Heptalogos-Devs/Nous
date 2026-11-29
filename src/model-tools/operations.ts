import {
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import {
  bindingListSchema,
  discoveredModelsSchema,
  modelProbeOutcomeSchema,
  modelRunOutcomeSchema,
  modelStreamOutcomeSchema,
  modelToolRequests,
  resultReadOutcomeSchema,
  toolPreviewOutcomeSchema,
} from "./contracts.js";
import {
  embeddingOutcomeSchema,
  embeddingProbeOutcomeSchema,
  embeddingRequests,
  vectorReadOutcomeSchema,
  type EmbeddingTools,
} from "./embeddings.js";
import type { ModelTools } from "./index.js";

export const modelToolOperation = {
  list: "model.list",
  discover: "model.discover",
  probe: "model.probe",
  run: "model.run",
  stream: "model.stream",
  preview: "prompt.preview",
  readResult: "results.view",
  embeddingRun: "embedding.run",
  embeddingEnsure: "embedding.ensure",
  embeddingProbe: "embedding.probe",
  embeddingInspect: "embedding.inspect",
} as const;

function showResults({ results }: Awaited<ReturnType<ModelTools["run"]>>) {
  return results
    .map(
      ({ ref, value }) =>
        `${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n\n${ref}`,
    )
    .join("\n\n");
}

export function modelToolOperations<
  App extends { modelTools: ModelTools; embeddingTools: EmbeddingTools },
>(): readonly AnyOperation<App>[] {
  const op = defineOperation<App>();
  const { read, write } = standardPermission;
  const viewer = { readOnlyHint: true, idempotentHint: true } as const;
  return [
    op({
      id: modelToolOperation.list,
      description: "List configured model bindings and declared capabilities.",
      permission: read,
      input: modelToolRequests.list,
      output: bindingListSchema,
      http: [{ method: "GET", path: "/models" }],
      mcp: viewer,
      execute: ({ modelTools }) => modelTools.list(),
      present: (bindings) =>
        bindings
          .map(
            ({ name, binding }) =>
              `${name} · ${binding.providerModel} (${binding.capabilities.operations.join(", ")})`,
          )
          .join("\n"),
    }),
    op({
      id: modelToolOperation.discover,
      description: "List models from a configured provider connection.",
      permission: read,
      input: modelToolRequests.discover,
      output: discoveredModelsSchema,
      http: [{ method: "POST", path: "/models/discover" }],
      execute: ({ modelTools }, input, context) => modelTools.discover(input, context.options),
      present: ({ models }) => models.join("\n"),
    }),
    op({
      id: modelToolOperation.probe,
      description: "Run a live model probe on the selected material and save the result.",
      permission: write,
      input: modelToolRequests.probe,
      output: modelProbeOutcomeSchema,
      http: [{ method: "POST", path: "/models/probe" }],
      execute: ({ modelTools }, input, context) => modelTools.probe(input, context.options),
      present: ({ result }) => showResults({ results: [result] }),
    }),
    op({
      id: modelToolOperation.run,
      description: "Generate and save one joint result or independent results.",
      permission: write,
      input: modelToolRequests.run,
      output: modelRunOutcomeSchema,
      http: [{ method: "POST", path: "/models/run" }],
      execute: ({ modelTools }, input, context) => modelTools.run(input, context.options),
      present: showResults,
    }),
    op({
      id: modelToolOperation.stream,
      description: "Stream generated text and save the completed model results.",
      permission: write,
      kind: "stream",
      input: modelToolRequests.stream,
      output: modelStreamOutcomeSchema,
      http: [{ method: "POST", path: "/models/stream" }],
      mcp: { expose: false },
      execute: ({ modelTools }, input, context) => modelTools.stream(input, context.options),
      present: ({ results, streamText }) =>
        streamText ? results.map(({ ref }) => ref).join("\n") : showResults({ results }),
    }),
    op({
      id: modelToolOperation.preview,
      description: "Preview a task prompt and its actual material preparation plan.",
      permission: read,
      input: modelToolRequests.preview,
      output: toolPreviewOutcomeSchema,
      http: [{ method: "POST", path: "/prompts/preview" }],
      mcp: viewer,
      execute: ({ modelTools }, input, context) => modelTools.preview(input, context.options),
    }),
    op({
      id: modelToolOperation.readResult,
      description:
        "Read saved model or media outputs and optionally expand their original sources.",
      permission: read,
      input: modelToolRequests.readResult,
      output: resultReadOutcomeSchema,
      http: [{ method: "POST", path: "/results/view" }],
      mcp: viewer,
      execute: ({ modelTools }, input, context) => modelTools.readResult(input, context.options),
      present: ({ result, sourceViews }) =>
        [
          showResults({ results: [result] }),
          ...sourceViews.map(({ ref, text }) => [ref, text].filter(Boolean).join("\n")),
        ].join("\n\n"),
    }),
    ...([modelToolOperation.embeddingRun, modelToolOperation.embeddingEnsure] as const).map((id) =>
      op({
        id,
        description: "Adopt or reuse vector rows for ordered, exact model inputs.",
        permission: write,
        input: embeddingRequests.run,
        output: embeddingOutcomeSchema,
        http: [
          {
            method: "POST",
            path: id === modelToolOperation.embeddingRun ? "/embeddings/run" : "/embeddings/ensure",
          },
        ],
        execute: ({ embeddingTools }, input, context) =>
          embeddingTools.ensure(input, context.options),
        present: ({ space, purpose, rows, results }) =>
          [`${space.id} · ${rows.length} × ${space.dimensions} (${purpose})`, ...results].join(
            "\n",
          ),
      }),
    ),
    op({
      id: modelToolOperation.embeddingProbe,
      description: "Measure a live embedding binding on sample or supplied inputs.",
      permission: read,
      input: embeddingRequests.probe,
      output: embeddingProbeOutcomeSchema,
      http: [{ method: "POST", path: "/embeddings/probe" }],
      execute: ({ embeddingTools }, input, context) => embeddingTools.probe(input, context.options),
    }),
    op({
      id: modelToolOperation.embeddingInspect,
      description: "Read the values of one saved vector row in its original space and purpose.",
      permission: read,
      input: embeddingRequests.inspect,
      output: vectorReadOutcomeSchema,
      http: [{ method: "POST", path: "/embeddings/inspect" }],
      mcp: viewer,
      execute: ({ embeddingTools }, input, context) =>
        embeddingTools.inspect(input, context.options),
    }),
  ];
}
