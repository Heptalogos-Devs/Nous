import {
  artifactRefSchema,
  base64Schema,
  rangeSchema,
  jsonSchema,
  savedResultSchema,
  selectionSchema,
  sourceCoverageSchema,
} from "@themelios/core";
import {
  modelBindingSchema,
  modelNameSchema,
  modelParametersSchema,
  previewSchema,
  rawPromptPreviewSchema,
} from "@themelios/models";
import { z } from "zod";

const text = z.string().min(1);
export const toolSourceSchema = z.union([
  z.strictObject({ artifact: text, range: rangeSchema.optional() }),
  z.strictObject({ text, name: text.optional() }),
]);
export type ToolSource = z.input<typeof toolSourceSchema>;
const previewSourceSchema = z.union([
  toolSourceSchema,
  z.strictObject({ bytesBase64: base64Schema, name: text }),
]);
export type PreviewSource = z.input<typeof previewSourceSchema>;
export const documentModeSchema = z.enum(["auto", "text", "visual"]);
export const languageArgumentsSchema = z.strictObject({
  model: modelNameSchema.optional(),
  question: z.string().optional(),
  instructions: z.string().optional(),
  schema: z.record(z.string(), jsonSchema).optional(),
  documentMode: documentModeSchema.optional(),
  withoutAudio: z.boolean().optional(),
  parameters: modelParametersSchema.optional(),
});
export type LanguageArguments = z.output<typeof languageArgumentsSchema>;
const modelRun = languageArgumentsSchema.extend({
  task: modelNameSchema,
  sources: z.array(toolSourceSchema).min(1),
  perBatch: z.boolean().optional(),
});

export const modelToolRequests = {
  list: z.strictObject({}),
  discover: z.strictObject({ connection: modelNameSchema }),
  probe: z.strictObject({ model: modelNameSchema, source: toolSourceSchema.optional() }),
  run: modelRun,
  stream: modelRun.extend({
    reportRequest: z.boolean().optional(),
    streamText: z.boolean().optional(),
  }),
  preview: modelRun.extend({
    sources: z.array(previewSourceSchema).optional(),
    mode: z.enum(["prompt", "route"]).optional(),
    prompt: modelNameSchema.optional(),
  }),
  readResult: z.strictObject({ ref: text, sources: z.boolean().optional() }),
};
export const bindingListSchema = z.array(
  z.strictObject({ name: modelNameSchema, binding: modelBindingSchema }),
);
export const discoveredModelsSchema = z.strictObject({
  connection: modelNameSchema,
  models: z.array(text),
});
export const modelRunOutcomeSchema = z.strictObject({ results: z.array(savedResultSchema) });
export const modelStreamOutcomeSchema = modelRunOutcomeSchema.extend({ streamText: z.boolean() });
export const toolPreviewOutcomeSchema = z.strictObject({
  previews: z.array(z.union([previewSchema, rawPromptPreviewSchema])),
});
export const modelProbeOutcomeSchema = z.strictObject({
  model: modelNameSchema,
  operation: z.literal("generate"),
  result: savedResultSchema,
  tested: z.array(z.strictObject({ mediaType: text, coverage: sourceCoverageSchema })),
});
export const resultReadOutcomeSchema = z.strictObject({
  result: savedResultSchema,
  sourceViews: z.array(
    z.strictObject({
      ref: artifactRefSchema,
      selection: selectionSchema,
      mediaType: text,
      text: z.string().optional(),
    }),
  ),
});

export type ModelToolRequest<K extends keyof typeof modelToolRequests> = z.input<
  (typeof modelToolRequests)[K]
>;
