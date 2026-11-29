import { defineTask, type TaskDefinition } from "@themelios/models";
import type { Json } from "@themelios/core";
import { z } from "zod";
import { annotationProposalSchema } from "./contracts.js";

export const annotationTaskId = "concept-annotation";
const term = z.string().trim().min(1);
const localKey = z.string().regex(/^[A-Za-z0-9_-]+$/);
const modelAnnotationSchema = annotationProposalSchema.extend({
  concepts: z.array(annotationProposalSchema.shape.concepts.element.omit({ aliases: true }).required({ reuseKey: true })),
});

export const conceptTasks: readonly TaskDefinition<Json, Json, unknown>[] = [
  defineTask({
    id: annotationTaskId,
    title: "Propose manuscript concepts",
    purpose: "Locate concepts and their ordered paths in a frozen manuscript.",
    input: z.strictObject({
      known: z.array(z.strictObject({ key: localKey, label: term, description: term })).default([]),
    }),
    output: { kind: "json", schema: modelAnnotationSchema },
    requirements: { minMaterials: 1, inputs: [{ mediaType: "text/*", accepts: [["text"]] }] },
    templates: { system: "system.md.liquid", user: "user.md.liquid" },
  }),
];
