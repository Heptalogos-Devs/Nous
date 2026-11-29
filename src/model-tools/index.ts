import type { ApplicationApi } from "@themelios/application";
import type { Materials } from "@themelios/content";
import {
  appError,
  createFlow,
  decodeUtf8,
  inlineText,
  isTextMedia,
  mediaProbeBytes,
  parseValue,
  probeMediaType,
  textMediaForName,
  type CallOptions,
  type Completed,
  type Flow,
  type Json,
  type Material,
  type SavedResult,
  type Selection,
} from "@themelios/core";
import {
  defineTask,
  textOutput,
  type Models,
  type PreparationPolicy,
  type TaskCallOptions,
  type TaskDefinition,
  type TaskMaterial,
} from "@themelios/models";
import type { Execution } from "@themelios/runtime";
import { z } from "zod";
import {
  languageArgumentsSchema,
  modelToolRequests,
  type LanguageArguments,
  type ModelToolRequest,
  type PreviewSource,
  type ToolSource,
} from "./contracts.js";
import { toolTasks } from "./tasks.js";
import { withOperationDetails } from "../operation-error.js";

type LanguageTask = TaskDefinition<Json, Json, unknown>;
type CompletionTransform = (result: Completed) => Completed | Promise<Completed>;
const asMarkdown = "text/markdown";

export interface ModelToolDependencies {
  api: Pick<ApplicationApi, "materials" | "results" | "prompts">;
  models: () => Models;
  execution: Execution;
}

function toolMaterial(materials: Materials, input: ToolSource): TaskMaterial {
  const source =
    "artifact" in input
      ? { ref: materials.resolve(input.artifact), ...(input.range && { range: input.range }) }
      : inlineText(input.text, input.name);
  return { source, role: "primary" };
}

async function previewMaterial(materials: Materials, input: PreviewSource): Promise<TaskMaterial> {
  if (!("bytesBase64" in input)) return toolMaterial(materials, input);
  const bytes = Buffer.from(input.bytesBase64, "base64");
  let mediaType =
    (await probeMediaType(bytes.subarray(0, mediaProbeBytes))) ?? textMediaForName(input.name);
  if (!mediaType) {
    try {
      decodeUtf8(bytes);
      mediaType = "text/plain";
    } catch {
      mediaType = "application/octet-stream";
    }
  }
  return { source: { bytes, mediaType, name: input.name }, role: "primary" };
}

function selectTask(id: string, input: LanguageArguments, rawPreview = false): LanguageTask {
  let selected = toolTasks.find((task) => task.id === id);
  if (!selected) throw appError("model.task_not_found", { details: { task: id } });
  if (id === "custom-reading") {
    if (!input.schema) {
      if (!rawPreview) throw appError("model.schema_required", { details: { task: id } });
      selected = { ...selected, output: textOutput };
    } else
      try {
        selected = defineTask({
          ...selected,
          output: { kind: "json", schema: z.fromJSONSchema(input.schema) as z.ZodType<Json> },
        });
      } catch (cause) {
        throw appError("model.schema_invalid", { cause, details: { task: id } });
      }
  } else if (input.schema !== undefined) {
    throw appError("model.schema_not_supported", { details: { task: id } });
  }
  const { documentMode, withoutAudio } = input;
  if ((!documentMode || documentMode === "auto") && !withoutAudio) return selected;
  const inputs = selected.requirements.inputs.map((entry) => {
    if (entry.mediaType === "application/pdf" && documentMode && documentMode !== "auto")
      return {
        ...entry,
        accepts: [[documentMode === "visual" ? ("visual" as const) : ("text" as const)]],
      };
    if (entry.mediaType === "video/*" && withoutAudio)
      return { ...entry, accepts: [["visual" as const, "motion" as const], ["visual" as const]] };
    return entry;
  });
  return { ...selected, requirements: { ...selected.requirements, inputs } };
}

function preparationFor(input: LanguageArguments): PreparationPolicy | undefined {
  const representations: NonNullable<PreparationPolicy["representations"]>[number][] = [];
  if (input.documentMode === "visual" || input.documentMode === "text")
    representations.push({
      mediaType: "application/pdf",
      recipe: input.documentMode === "visual" ? "pdf.render" : "pdf.text",
    });
  if (input.withoutAudio)
    representations.push({
      mediaType: "video/*",
      recipe: "video.clip",
      parameters: { withoutAudio: true },
      alternatives: [{ recipe: "video.frame" }],
    });
  return representations.length ? { representations } : undefined;
}

function configuredRequest(input: LanguageArguments, materials: readonly TaskMaterial[]) {
  const { question = "", instructions = "", model, parameters } = input;
  const preparation = preparationFor(input);
  return {
    materials,
    variables: { question, instructions },
    ...(model && { model }),
    ...(parameters && { parameters }),
    ...(preparation && { preparation }),
  };
}

function inputGroups<T>(sources: readonly T[], perBatch = false): readonly (readonly T[])[] {
  return perBatch && sources.length > 1 ? sources.map((item) => [item]) : [sources];
}

function outputMaterial(value: Json) {
  return typeof value === "string"
    ? { name: "output.md", bytes: Buffer.from(value), mediaType: asMarkdown }
    : {
        name: "output.json",
        bytes: Buffer.from(JSON.stringify(value, null, 2) + "\n"),
        mediaType: "application/json",
      };
}

async function addToolFiles(
  materials: Materials,
  completed: Completed,
  signal: AbortSignal,
): Promise<Completed> {
  const output = outputMaterial(completed.value);
  const files = [
    ...completed.files,
    {
      name: output.name,
      material: output,
      sourceIndices: completed.inputs.map((_, index) => index),
    },
  ];
  if (completed.producer.name === "select-passages") {
    const selected = completed.value as { keys: string[] };
    const want = new Set(selected.keys);
    const items = completed.inputs.flatMap((use, index) =>
      use.key && want.has(use.key) ? [{ use, index }] : [],
    );
    const passages = await Promise.all(
      items.map(async ({ use }) => ({
        key: use.key ?? null,
        passages: await Promise.all(
          use.delivered.map((part) => describePart(materials, part, signal)),
        ),
      })),
    );
    const material = {
      name: "passages.json",
      bytes: Buffer.from(JSON.stringify(passages, null, 2)),
      mediaType: "application/json",
    };
    files.push({ name: material.name, material, sourceIndices: items.map(({ index }) => index) });
  }
  return { ...completed, files };
}

async function describePart(materials: Materials, part: Material, signal: AbortSignal) {
  if ("ref" in part) {
    const info = materials.inspect(part.ref);
    return {
      selection: part,
      ...(isTextMedia(info.mediaType) && { text: await materials.text(part, { signal }) }),
    };
  }
  if ("bytes" in part && isTextMedia(part.mediaType))
    return { text: new TextDecoder().decode(part.bytes) };
  return {};
}

/** On-demand model operations use the same task preparation, provider and saved-result owner as authoring. */
export function createModelTools({ api, models, execution }: ModelToolDependencies) {
  const { materials, results } = api;

  async function save(
    completed: Completed,
    signal: AbortSignal,
    decorate?: CompletionTransform,
  ): Promise<SavedResult> {
    const withFiles = await addToolFiles(materials, completed, signal);
    return results.save(decorate ? await decorate(withFiles) : withFiles, { signal });
  }

  async function complete(
    taskId: string,
    raw: LanguageArguments,
    materials: readonly TaskMaterial[],
    options: TaskCallOptions = {},
    decorate?: CompletionTransform,
  ) {
    const input = parseValue(languageArgumentsSchema, raw, "input.invalid");
    return execution.run(
      "modelTools.complete",
      async (signal) => {
        const selected = selectTask(taskId, input);
        const result = await models().tasks.run(selected, configuredRequest(input, materials), {
          ...options,
          signal,
          captureRequest: true,
        });
        return save(result, signal, decorate);
      },
      options,
    );
  }

  async function run(raw: ModelToolRequest<"run">, options: TaskCallOptions = {}) {
    const input = parseValue(modelToolRequests.run, raw, "input.invalid");
    for await (const event of batchFlow(
      { ...input, streamText: false },
      "modelTools.run",
      options,
    )) {
      if (event.type === "result") return { results: event.value.results };
    }
    throw appError("model.incomplete", { details: { task: input.task } });
  }

  function stream(
    raw: ModelToolRequest<"stream">,
    options: TaskCallOptions = {},
  ): Flow<{ results: SavedResult[]; streamText: boolean }> {
    const input = parseValue(modelToolRequests.stream, raw, "input.invalid");
    return batchFlow(input, "modelTools.stream", options);
  }

  function batchFlow(
    input: z.output<typeof modelToolRequests.stream>,
    operation: "modelTools.run" | "modelTools.stream",
    options: TaskCallOptions,
  ) {
    const streamText = input.streamText ?? true;
    return execution.flow(
      operation,
      (signal) =>
        createFlow(
          operation,
          async function* (call) {
            const selected = selectTask(input.task, input);
            const output: SavedResult[] = [];
            try {
              for (const group of inputGroups(
                input.sources.map((source) => toolMaterial(materials, source)),
                input.perBatch,
              )) {
                for await (const update of models().tasks.stream(
                  selected,
                  configuredRequest(input, group),
                  {
                    ...options,
                    signal: call.signal,
                    captureRequest: true,
                    streamText,
                    reportRequest: input.reportRequest ?? false,
                  },
                )) {
                  if (update.type === "result") output.push(await save(update.value, call.signal));
                  else yield update;
                }
              }
              return { results: output, streamText };
            } catch (cause) {
              if (!output.length) throw cause;
              throw withOperationDetails(cause, { completed: output.map(({ ref }) => ref) });
            }
          },
          { signal },
        ),
      options,
    );
  }

  return {
    list() {
      return [...models().list()];
    },
    discover(raw: ModelToolRequest<"discover">, call?: CallOptions) {
      const { connection } = parseValue(modelToolRequests.discover, raw, "input.invalid");
      return execution.run(
        "modelTools.discover",
        async (signal) => ({
          connection,
          models: [...(await models().discover(connection, { ...call, signal }))],
        }),
        call,
      );
    },
    async probe(raw: ModelToolRequest<"probe">, call?: CallOptions) {
      const { model, source } = parseValue(modelToolRequests.probe, raw, "input.invalid");
      const result = await complete(
        "describe-media",
        {
          model,
          instructions:
            "Describe the supplied material briefly using the features you can observe.",
        },
        [
          toolMaterial(
            materials,
            source ?? { text: "The municipal library is open from Tuesday through Saturday." },
          ),
        ],
        call,
      );
      return {
        model,
        operation: "generate" as const,
        result,
        tested: result.inputs.flatMap(({ original, coverage }) =>
          original && coverage ? [{ mediaType: original.mediaType, coverage }] : [],
        ),
      };
    },
    run,
    stream,
    complete,
    preview(raw: ModelToolRequest<"preview">, call?: CallOptions) {
      const input = parseValue(modelToolRequests.preview, raw, "input.invalid");
      return execution.run(
        "modelTools.preview",
        async (signal) => {
          const mode = input.mode ?? (input.model ? "route" : "prompt");
          let task = selectTask(input.task, input, mode === "prompt");
          if (input.prompt && input.prompt !== task.id) {
            const resource = toolTasks.find(({ id }) => id === input.prompt);
            if (!resource || "inline" in resource.templates)
              throw appError("prompt.resource_missing", {
                details: { task: input.task, resource: input.prompt },
              });
            task = { ...task, templates: { ...resource.templates, resourceId: resource.id } };
          }
          const sources = input.sources ?? [];
          if (!sources.length)
            task = { ...task, requirements: { ...task.requirements, minMaterials: 0 } };
          const previews = [];
          const prepared = await Promise.all(
            sources.map((source) => previewMaterial(materials, source)),
          );
          const pipeline = models().tasks;
          for (const group of inputGroups(prepared, input.perBatch)) {
            const compiled = configuredRequest(input, group);
            const options = { ...call, signal };
            previews.push(
              await (mode === "route"
                ? pipeline.preview(task, compiled, options)
                : pipeline.previewPrompt(task, compiled, options)),
            );
          }
          return { previews };
        },
        call,
      );
    },
    readResult(raw: ModelToolRequest<"readResult">, call?: CallOptions) {
      const input = parseValue(modelToolRequests.readResult, raw, "input.invalid");
      return execution.run(
        "modelTools.readResult",
        async (signal) => {
          const result = await results.read(materials.resolve(input.ref), { ...call, signal });
          const sourceViews =
            input.sources === false
              ? []
              : await Promise.all(
                  result.inputs.map(
                    async ({
                      source,
                    }): Promise<{
                      ref: string;
                      selection: Selection;
                      mediaType: string;
                      text?: string;
                    }> => {
                      const { mediaType, sizeBytes } = materials.inspect(source.ref);
                      let body: string | undefined;
                      if (isTextMedia(mediaType)) {
                        const requestedRange = source.range ?? {
                          kind: "text" as const,
                          start: 0,
                          end: sizeBytes,
                        };
                        body = await materials.text(
                          { ...source, range: requestedRange },
                          { signal },
                        );
                      }
                      return {
                        ref: source.ref,
                        selection: source,
                        mediaType,
                        ...(body === undefined ? {} : { text: body }),
                      };
                    },
                  ),
                );
          return { result, sourceViews };
        },
        call,
      );
    },
  };
}

export type ModelTools = ReturnType<typeof createModelTools>;
