import { artifactInfoSchema } from "@themelios/content";
import { rangeSchema, savedResultSchema, selectionSchema } from "@themelios/core";
import { modelNameSchema } from "@themelios/models";
import { z } from "zod";
import { languageArgumentsSchema } from "../model-tools/contracts.js";

const mediaSource = z.strictObject({ artifact: z.string().min(1), range: rangeSchema.optional() });
export const mediaToolRequests = {
  inspect: z.strictObject({ source: mediaSource }),
  analyze: languageArgumentsSchema.extend({
    source: mediaSource,
    strategy: z.enum(["description_only", "direct_structured", "describe_then_structure"]),
    ranges: z.array(rangeSchema).min(1).optional(),
    perBatch: z.boolean().optional(),
    task: modelNameSchema.optional(),
    descriptionTask: modelNameSchema.optional(),
    descriptionModel: modelNameSchema.optional(),
    description: z.string().min(1).optional(),
  }),
  transcribe: z.strictObject({
    source: mediaSource,
    model: modelNameSchema,
    language: z.string().min(1).optional(),
    hint: z.string().optional(),
    timestamps: z.enum(["segment", "word"]).optional(),
  }),
};

export const mediaInspectOutcomeSchema = z.strictObject({
  artifact: artifactInfoSchema,
  selection: selectionSchema,
});
export const mediaAnalyzeOutcomeSchema = z.strictObject({
  original: artifactInfoSchema,
  descriptions: z.array(savedResultSchema),
  results: z.array(savedResultSchema),
});
export type MediaToolRequest<K extends keyof typeof mediaToolRequests> = z.input<
  (typeof mediaToolRequests)[K]
>;
