import { artifactRefSchema, selectionSchema } from "@themelios/core";
import { modelNameSchema } from "@themelios/models";
import { z } from "zod";
import { annotationRefSchema, conceptRevisionRefSchema } from "../concepts/contracts.js";
import {
  namespaceSchema,
  namespaceSelectorSchema,
  revisionRefSchema,
} from "../manuscripts/index.js";
import { workQueryContextSchema } from "../work/contracts.js";
import {
  collectionContextFragment,
  collectionCue,
  collectionFilter,
} from "./collections/contracts.js";

const snapshotRef = z.string().regex(/^wave:[0-9a-f]{64}$/);
export const waveMode = z.enum([
  "lexical",
  "semantic",
  "dense",
  "hybrid",
  "topology",
  "tagmemo",
  "rivermemo",
  "dtsc",
]);

export const waveQueryInput = z
  .strictObject({
    text: z.string().trim().min(1).max(8_192),
    namespace: namespaceSelectorSchema.optional(),
    snapshot: snapshotRef.optional(),
    limit: z.int().min(1).max(100).optional(),
    mode: waveMode.default("lexical"),
    model: modelNameSchema.optional(),
    includeReview: z.boolean().optional(),
    includeExploration: z.boolean().optional(),
    contextFragments: z.array(collectionContextFragment).max(256).default([]),
    coreConcepts: z.array(z.string().min(1)).default([]),
    cues: z.array(collectionCue).default([]),
    filter: collectionFilter.optional(),
    purpose: z.string().min(1).optional(),
    explain: z.boolean().default(false),
  })
  .superRefine(({ mode, model, namespace, snapshot }, context) => {
    if (mode !== "lexical" && model === undefined && snapshot === undefined) {
      context.addIssue({
        code: "custom",
        path: ["model"],
        message: "Select an embedding model for vector retrieval.",
      });
    }
    if (namespace !== undefined && snapshot !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["namespace"],
        message: "Select a namespace or a saved snapshot.",
      });
    }
  });

const wavePassage = z.strictObject({ text: z.string(), selection: selectionSchema });
const waveSpace = z.strictObject({
  id: modelNameSchema,
  dimensions: z.int().positive(),
  normalization: z.enum(["none", "l2"]),
  fingerprint: z.hash("sha256"),
});
const waveTopology = z.strictObject({
  baseline: z.number(),
  pathBonus: z.number(),
  graphBonus: z.number(),
  path: z
    .strictObject({
      annotation: annotationRefSchema,
      revision: revisionRefSchema,
      key: z.string(),
      label: z.string(),
      occurrences: z.array(
        z.strictObject({ concept: conceptRevisionRefSchema, selection: selectionSchema }),
      ),
    })
    .optional(),
  witnesses: z.array(
    z.strictObject({
      from: conceptRevisionRefSchema,
      to: conceptRevisionRefSchema,
      third: conceptRevisionRefSchema,
      sources: z.tuple([revisionRefSchema, revisionRefSchema]),
      support: z.number(),
    }),
  ),
});
const waveHit = z.strictObject({
  revision: revisionRefSchema,
  title: z.string().nullable(),
  score: z.number(),
  channels: z.strictObject({
    lexical: z.number().optional(),
    semantic: z.number().optional(),
    topology: z.number().optional(),
    tagmemo: z.number().optional(),
    dtsc: z.number().optional(),
  }),
  bases: z.strictObject({
    lexical: selectionSchema.optional(),
    semantic: selectionSchema.optional(),
    topology: selectionSchema.optional(),
    tagmemo: selectionSchema.optional(),
    dtsc: selectionSchema.optional(),
  }),
  topology: waveTopology.optional(),
  selection: selectionSchema,
  passage: wavePassage.optional(),
});
export const waveQueryResult = z.strictObject({
  namespace: namespaceSchema,
  snapshot: snapshotRef,
  query: z.string(),
  purpose: z.string().optional(),
  context: workQueryContextSchema.optional(),
  fragments: z
    .array(
      z.strictObject({
        key: z.string(),
        role: z.string(),
        sequence: z.int(),
        weight: z.number(),
        text: z.string(),
        selections: z.array(selectionSchema),
      }),
    )
    .optional(),
  model: modelNameSchema.optional(),
  space: waveSpace.optional(),
  mode: waveMode,
  scoreKind: z.enum(["bm25", "cosine", "rrf", "river", "tagmemo", "dtsc"]),
  dtsc: z.strictObject({ applied: z.boolean(), fallback: z.string().optional() }).optional(),
  trace: z
    .strictObject({
      considered: z.int().nonnegative(),
      paths: z.int().nonnegative(),
      core: z.array(z.string()),
    })
    .optional(),
  hits: z.array(waveHit),
});
export const waveCapture = z.strictObject({
  namespace: namespaceSchema,
  revisions: z.array(revisionRefSchema),
  annotations: z.array(annotationRefSchema).optional(),
  embedding: z.strictObject({ model: modelNameSchema, space: waveSpace }).optional(),
});
export const waveEvidenceRefInput = z.strictObject({ ref: z.string().min(1) });
export const waveEvidence = z.strictObject({ ref: artifactRefSchema, view: waveQueryResult });
export const waveFollowInput = waveEvidenceRefInput.extend({ rank: z.int().positive() });
export const waveFollowResult = z.strictObject({
  ref: artifactRefSchema,
  rank: z.int().positive(),
  revision: revisionRefSchema,
  passage: wavePassage,
});

export const waveRefreshInput = z.strictObject({
  namespace: namespaceSelectorSchema.optional(),
  model: modelNameSchema.optional(),
});
export const waveRefreshResult = z.strictObject({
  namespace: namespaceSchema,
  records: z.int().nonnegative(),
  embedded: z.int().nonnegative(),
});

export type WaveQueryInput = z.input<typeof waveQueryInput>;
export type WaveQueryResult = z.output<typeof waveQueryResult>;
export type WaveCapture = z.output<typeof waveCapture>;
export type WaveHit = z.output<typeof waveHit>;
export type WaveEvidence = z.output<typeof waveEvidence>;
export type WaveFollowResult = z.output<typeof waveFollowResult>;
export type WaveRefreshInput = z.input<typeof waveRefreshInput>;
