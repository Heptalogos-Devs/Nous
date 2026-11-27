import {
  artifactRefSchema,
  rangeSchema,
  temporalValueSchema,
} from "@themelios/core";
import { z } from "zod";

export const recordKindSchema = z.enum(["note", "journal"]);
export const sourceRoleSchema = z.enum([
  "reference",
  "current_basis",
  "inspiration",
]);
export const supportKindSchema = z.enum([
  "source",
  "interpretation",
  "hypothesis",
  "imagination",
]);
export const stageModeSchema = z.enum(["skip", "wait", "background"]);

export const sourceInputSchema = z.strictObject({
  role: sourceRoleSchema.default("reference"),
  kind: supportKindSchema.default("source"),
  joint: z.string().min(1).optional(),
  target: z.string().min(1),
  range: rangeSchema.optional(),
  label: z.string().min(1).optional(),
});
export type SourceInput = z.output<typeof sourceInputSchema>;

export const sourceChangeSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("inherit") }),
  z.strictObject({ mode: z.literal("clear") }),
  z.strictObject({
    mode: z.literal("replace"),
    sources: z.array(sourceInputSchema),
  }),
  z.strictObject({
    mode: z.literal("append"),
    sources: z.array(sourceInputSchema),
  }),
  z.strictObject({
    mode: z.literal("remove"),
    ordinals: z.array(z.int().positive()).min(1),
  }),
]);
export type SourceChange = z.output<typeof sourceChangeSchema>;

export const axesInputSchema = z
  .strictObject({
    occurred: temporalValueSchema.optional(),
    observed: temporalValueSchema.optional(),
    formed: temporalValueSchema.optional(),
    valid: temporalValueSchema.optional(),
  })
  .optional();

export const afterWriteSchema = z
  .strictObject({
    annotation: stageModeSchema.optional(),
    refresh: stageModeSchema.optional(),
  })
  .optional();

export const manuscriptFields = {
  namespace: z.string().min(1).optional(),
  title: z.string().optional(),
  author: z.string().optional(),
  viewpoint: z.string().optional(),
  purpose: z.string().optional(),
  recall: z.boolean().optional(),
  time: axesInputSchema,
  afterWrite: afterWriteSchema,
};

export const createRecordSchema = z.strictObject({
  ...manuscriptFields,
  body: z.string(),
  sources: z.array(sourceInputSchema).optional(),
});
export type CreateRecordInput = z.output<typeof createRecordSchema>;

export const replaceRecordSchema = z.strictObject({
  ...manuscriptFields,
  target: z.string().min(1),
  expected: z.string().min(1),
  body: z.string(),
  sources: sourceChangeSchema.optional(),
});
export type ReplaceRecordInput = z.output<typeof replaceRecordSchema>;

export const patchRecordSchema = z.strictObject({
  ...manuscriptFields,
  target: z.string().min(1),
  expected: z.string().min(1),
  edits: z
    .array(
      z.strictObject({
        start: z.int().nonnegative(),
        end: z.int().nonnegative(),
        text: z.string(),
      }),
    )
    .min(1),
  sources: sourceChangeSchema.optional(),
});
export type PatchRecordInput = z.output<typeof patchRecordSchema>;

export const readRecordSchema = z.strictObject({
  target: z.string().min(1),
  namespace: z.string().min(1).optional(),
  blocks: z.boolean().optional(),
  sources: z.boolean().optional(),
});

export const listRecordSchema = z.strictObject({
  namespace: z.string().min(1).optional(),
  limit: z.int().min(1).max(1000).default(100),
});

export const historySchema = z.strictObject({
  target: z.string().min(1),
  namespace: z.string().min(1).optional(),
});

export const diffSchema = z.strictObject({
  target: z.string().min(1),
  from: z.int().positive(),
  to: z.int().positive().optional(),
  namespace: z.string().min(1).optional(),
});

export const stateChangeSchema = z.strictObject({
  target: z.string().min(1),
  expected: z.string().min(1),
  namespace: z.string().min(1).optional(),
  afterWrite: afterWriteSchema,
});

export const recallSchema = stateChangeSchema.extend({
  recall: z.boolean(),
});

export const namespaceNameSchema = z.strictObject({
  name: z.string().min(1),
});
export const namespaceRenameSchema = z.strictObject({
  target: z.string().min(1),
  name: z.string().min(1),
});

export const revisionViewSchema = z.strictObject({
  namespace: z.string(),
  namespaceId: z.string(),
  record: z.string(),
  revision: z.string(),
  ordinal: z.int().positive(),
  ref: z.string(),
  kind: recordKindSchema,
  title: z.string().optional(),
  author: z.string().optional(),
  viewpoint: z.string().optional(),
  purpose: z.string().optional(),
  recall: z.boolean(),
  archived: z.boolean(),
  bodyRef: artifactRefSchema,
  recordedAt: z.string(),
  recordedSeq: z.string(),
  currentOrdinal: z.int().positive(),
  generation: z.string(),
});
export type RevisionView = z.output<typeof revisionViewSchema>;

export const maintenanceSchema = z.strictObject({
  status: z.enum([
    "completed",
    "started",
    "not_started",
    "not_requested",
    "failed",
  ]),
  issues: z
    .array(
      z.strictObject({
        stage: z.enum(["annotation", "refresh"]),
        code: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
});
export type MaintenanceResult = z.output<typeof maintenanceSchema>;

export const writeResultSchema = z.strictObject({
  changed: z.boolean(),
  partial: z.boolean(),
  revision: revisionViewSchema,
  maintenance: maintenanceSchema,
});
export type WriteResult = z.output<typeof writeResultSchema>;

export const sourceViewSchema = z.strictObject({
  ordinal: z.int().positive(),
  role: sourceRoleSchema,
  kind: supportKindSchema,
  group: z.string(),
  roots: z.array(z.string()),
  target: z.string(),
  range: rangeSchema.optional(),
  label: z.string().optional(),
});

export const readResultSchema = revisionViewSchema.extend({
  body: z.string(),
  time: z.strictObject({
    occurred: temporalValueSchema,
    observed: temporalValueSchema,
    formed: temporalValueSchema,
    valid: temporalValueSchema,
    recorded: temporalValueSchema,
  }),
  blocks: z
    .array(
      z.strictObject({
        key: z.string(),
        kind: z.string(),
        depth: z.int().optional(),
        text: z.string(),
        range: rangeSchema,
      }),
    )
    .optional(),
  sourceList: z.array(sourceViewSchema).optional(),
});
export type ReadResult = z.output<typeof readResultSchema>;
