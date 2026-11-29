import type { Materials, Results } from "@themelios/content";
import {
  AppError,
  appError,
  mediaRangeFits,
  parseJson,
  parseValue,
  resultFile,
  resultValueOutput,
  resultValueSelection,
  selectionRangeKey,
  type CallOptions,
  type Completed,
  type Material,
  type SavedResult,
  type Selection,
} from "@themelios/core";
import type {
  ModelCapabilities,
  Models,
  TaskRequirements,
  TaskMaterial,
  TranscribeRequest,
} from "@themelios/models";
import type { Execution } from "@themelios/runtime";
import { z } from "zod";
import { documentModeSchema, type LanguageArguments } from "../model-tools/contracts.js";
import type { ModelTools } from "../model-tools/index.js";
import { mediaToolRequests, type MediaToolRequest } from "./contracts.js";
import { withOperationDetails } from "../operation-error.js";

const descriptionDefaults = { describe: "describe-media", extract: "extract-information" } as const;
const textCapability: ModelCapabilities = {
  operations: ["generate"],
  inputMimeTypes: ["text/plain"],
  needs: ["text"],
  structuredOutput: false,
  streaming: false,
};
const textInputs: TaskRequirements = {
  minMaterials: 1,
  inputs: [
    { mediaType: "text/*", accepts: [["text"]] },
    { mediaType: "application/json", accepts: [["text"]] },
    { mediaType: "application/pdf", accepts: [["text"]] },
  ],
};
const speechInputs: TaskRequirements = {
  minMaterials: 1,
  maxMaterials: 1,
  inputs: [
    { mediaType: "audio/*", accepts: [["speech"]] },
    { mediaType: "video/*", accepts: [["speech"]] },
  ],
};

/** Prepared derivatives retain their named result identity until a consumer needs the file selection. */
async function preparedTextSelection(
  results: Results,
  part: Material,
  call: CallOptions,
): Promise<Selection> {
  if ("ref" in part) return part;
  if (!("result" in part) || typeof part.result !== "string") {
    throw appError("media.preparation_unsaved");
  }
  const saved = await results.read(part.result, call);
  const name = part.output ?? resultValueOutput;
  if (name === resultValueOutput) return resultValueSelection(saved.ref);
  return resultFile(saved, name).material;
}

const contextSchema = z.strictObject({
  ref: z.string(),
  ranges: z.array(z.string()).min(1),
  question: z.string(),
  instructions: z.string(),
  task: z.string(),
  documentMode: documentModeSchema,
  withoutAudio: z.boolean(),
});
type DescriptionContext = z.output<typeof contextSchema>;

interface MediaDependencies {
  modelTools: Pick<ModelTools, "complete">;
  materials: Materials;
  results: Results;
  models: () => Models;
  execution: Execution;
}

function descriptionFacts(completed: Completed, context: DescriptionContext): Completed {
  const { details } = completed.producer;
  if (typeof completed.value !== "string" || !completed.value.trim())
    throw appError("media.description_invalid");
  return {
    ...completed,
    producer: {
      ...completed.producer,
      details: parseJson({ model: details ?? null, mediaDescription: context }),
    },
  };
}

function assertDescription(saved: SavedResult, expected: DescriptionContext): Selection {
  const details = saved.producer.details;
  const context = contextSchema.safeParse(
    details && typeof details === "object" && !Array.isArray(details)
      ? details.mediaDescription
      : undefined,
  );
  if (
    !context.success ||
    JSON.stringify(context.data) !== JSON.stringify(expected) ||
    saved.inputs.length !== expected.ranges.length ||
    saved.inputs.some(
      ({ source }, index) =>
        source.ref !== expected.ref || selectionRangeKey(source.range) !== expected.ranges[index],
    )
  )
    throw appError("media.description_mismatch", {
      details: {
        description: saved.ref,
        selection: { ref: expected.ref, ranges: expected.ranges },
      },
    });
  const outputs = saved.files.filter(({ name }) => name === "output.md");
  if (outputs.length !== 1)
    throw appError("media.description_invalid", { details: { description: saved.ref } });
  return outputs[0]!.material;
}

function preservePartial(
  cause: unknown,
  original: string,
  failedStage: string,
  selections: readonly Selection[],
  completed: readonly SavedResult[],
): never {
  throw withOperationDetails(cause, {
    original,
    failedStage,
    completed: completed.map(({ ref }) => ref),
    unfinished: parseJson(selections),
  });
}

type Analysis = z.output<typeof mediaToolRequests.analyze>;

function analysisPlan(input: Analysis, resolveSource: (source: Analysis["source"]) => Selection) {
  const {
    source,
    ranges,
    perBatch,
    strategy,
    description,
    descriptionTask,
    descriptionModel,
    task,
    ...args
  } = input;
  if (source.range && ranges) throw appError("media.range_conflict");
  if (description && strategy !== "describe_then_structure")
    throw appError("media.description_mismatch");
  if (description && perBatch && ranges && ranges.length !== 1)
    throw appError("media.description_mismatch");
  const selected = resolveSource(source);
  const selections = ranges?.map((range) => ({ ref: selected.ref, range })) ?? [selected];
  return {
    ref: selected.ref,
    units: perBatch ? selections.map((selection) => [selection]) : [selections],
    describe: strategy !== "direct_structured",
    extract: strategy !== "description_only",
    description,
    descriptionModel,
    descriptionId: descriptionTask ?? descriptionDefaults.describe,
    structureId: task ?? (args.schema ? "custom-reading" : descriptionDefaults.extract),
    args,
  };
}

export function createMediaTools({
  materials,
  results,
  models,
  execution,
  modelTools,
}: MediaDependencies) {
  function canonical(source: MediaToolRequest<"inspect">["source"]): Selection {
    return {
      ref: materials.resolve(source.artifact),
      ...(source.range && { range: source.range }),
    };
  }

  async function inspect(raw: MediaToolRequest<"inspect">, call?: CallOptions) {
    const input = parseValue(mediaToolRequests.inspect, raw, "input.invalid");
    const selection = canonical(input.source);
    const artifact = materials.inspect(selection.ref);
    const range = selection.range;
    if (range?.kind === "text" || range?.kind === "json") await materials.text(selection, call);
    else if (range && !mediaRangeFits(range, artifact.extent))
      throw appError("content.range_invalid", {
        details: { selection: parseJson(selection), extent: artifact.extent },
      });
    return { artifact, selection };
  }

  async function describeUnit(
    plan: ReturnType<typeof analysisPlan>,
    unit: readonly Selection[],
    primary: readonly TaskMaterial[],
    call: CallOptions,
  ) {
    const { args, ref, description, descriptionModel, descriptionId } = plan;
    const expected: DescriptionContext = {
      ref,
      ranges: unit.map(({ range }) => selectionRangeKey(range)),
      question: args.question ?? "",
      instructions: args.instructions ?? "",
      task: descriptionId,
      documentMode: args.documentMode ?? "auto",
      withoutAudio: args.withoutAudio ?? false,
    };
    const { schema: _schema, ...otherwise } = args;
    const descArguments: LanguageArguments = descriptionModel
      ? { ...otherwise, model: descriptionModel }
      : otherwise;
    const saved = description
      ? await results.read(materials.resolve(description), call)
      : await modelTools.complete(descriptionId, descArguments, primary, call, (result) =>
          descriptionFacts(result, expected),
        );
    return { selection: assertDescription(saved, expected), saved };
  }

  async function structureUnit(
    plan: ReturnType<typeof analysisPlan>,
    primary: readonly TaskMaterial[],
    context: Selection | undefined,
    call: CallOptions,
  ) {
    const { structureId, args } = plan;
    const materials = context
      ? [...primary, { source: context, role: "context" as const }]
      : primary;
    try {
      return await modelTools.complete(structureId, args, materials, call);
    } catch (cause) {
      // A text-only extractor can use the description while its Content lineage retains the originals.
      if (!context || !(cause instanceof AppError) || cause.code !== "input.capability_missing")
        throw cause;
      return modelTools.complete(structureId, args, [{ source: context, role: "primary" }], call);
    }
  }

  function analyze(raw: MediaToolRequest<"analyze">, options?: CallOptions) {
    const input = parseValue(mediaToolRequests.analyze, raw, "input.invalid");
    return execution.run(
      "media.analyze",
      async (signal) => {
        const call = { ...options, signal };
        const plan = analysisPlan(input, canonical);
        const original = materials.inspect(plan.ref);
        const descriptions: SavedResult[] = [];
        const structured: SavedResult[] = [];
        let finished = 0;
        let failedStage = "description";
        try {
          for (const unit of plan.units) {
            const primary = unit.map((source) => ({ source, role: "primary" as const }));
            let context: Selection | undefined;
            if (plan.describe) {
              failedStage = "description";
              const { selection, saved } = await describeUnit(plan, unit, primary, call);
              context = selection;
              descriptions.push(saved);
            }
            if (plan.extract) {
              failedStage = "structure";
              structured.push(await structureUnit(plan, primary, context, call));
            }
            finished++;
          }
        } catch (cause) {
          return preservePartial(cause, plan.ref, failedStage, plan.units.slice(finished).flat(), [
            ...descriptions,
            ...structured,
          ]);
        }
        return { original, descriptions, results: structured };
      },
      options,
    );
  }

  function transcribe(raw: MediaToolRequest<"transcribe">, options?: CallOptions) {
    const { source, model, language, hint, timestamps } = parseValue(
      mediaToolRequests.transcribe,
      raw,
      "input.invalid",
    );
    return execution.run(
      "media.transcribe",
      async (signal) => {
        const call = { ...options, signal };
        const selection = canonical(source);
        const client = models();
        const prepared = await client.preparation.prepare(
          [{ source: selection }],
          speechInputs,
          client.describe(model).capabilities,
          call,
        );
        const parts = prepared.parts.filter(
          (part) => part.kind === "media" && part.mediaType.startsWith("audio/"),
        );
        const audio = parts[0];
        if (parts.length !== 1 || audio?.kind !== "media")
          throw appError("media.transcription_audio_required");
        const request: TranscribeRequest = {
          model,
          audio,
          ...(language !== undefined && { language }),
          ...(hint !== undefined && { hint }),
          ...(timestamps !== undefined && { timestamps }),
        };
        const transcript = await client.transcribe(request, call);
        const file = {
          name: "transcript.txt",
          bytes: Buffer.from(transcript.text),
          mediaType: "text/plain",
        };
        const value = parseJson({
          text: transcript.text,
          segments: transcript.segments ?? [],
          language: transcript.language ?? null,
          durationMs: transcript.durationMs ?? null,
        });
        return results.save(
          {
            value,
            inputs: prepared.uses,
            files: [{ name: file.name, material: file, sourceIndices: [0] }],
            producer: {
              kind: "model",
              name: "speech.transcription",
              details: parseJson({
                model: transcript.model,
                request: {
                  language: language ?? null,
                  hint: hint ?? null,
                  timestamps: timestamps ?? null,
                },
                notices: transcript.notices,
              }),
            },
          },
          call,
        );
      },
      options,
    );
  }

  function prepareText(selections: readonly Selection[], options?: CallOptions) {
    return execution.run(
      "media.prepareText",
      async (signal) => {
        if (!selections.length) return [];
        const call = { ...options, signal };
        const prepared = await models().preparation.prepare(
          selections.map((source) => ({ source })),
          textInputs,
          textCapability,
          call,
        );
        return Promise.all(
          prepared.uses.flatMap((input, index) =>
            input.delivered.map(async (part, partIndex) => {
              const source = selections[index]!;
              const range = input.coverage?.delivered[partIndex]?.sourceRange;
              const origin: Selection =
                range && range.kind !== "timePoint" ? { ref: source.ref, range } : source;
              return { text: await preparedTextSelection(results, part, call), origins: [origin] };
            }),
          ),
        );
      },
      options,
    );
  }

  return { inspect, analyze, transcribe, prepareText };
}

export type MediaTools = ReturnType<typeof createMediaTools>;
