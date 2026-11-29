import { artifactRefSchema, instantSchema, selectionSchema } from "@themelios/core";
import { z } from "zod";
import {
  namespaceRefSchema,
  namespaceSchema,
  namespaceSelectorSchema,
  revisionRefSchema,
} from "../manuscripts/index.js";

const text = z.string().trim().min(1);
const key = z.string().regex(/^[A-Za-z0-9_-]+$/);
const occurrenceKey = z.string().regex(/^[A-Za-z0-9_-]+(?:#[1-9]\d*)?$/);
const id = z.uuid();
const ordinal = z.int().positive();
const conceptRefSchema = z.strictObject({
  instanceId: id,
  namespaceId: id,
  id,
  identifier: text,
});
export const conceptRevisionRefSchema = z.strictObject({
  concept: conceptRefSchema,
  id,
  ordinal,
  identifier: text,
});
const conceptTargetSchema = z.union([text, conceptRefSchema, conceptRevisionRefSchema]);
const conceptExactSchema = z.union([text, conceptRevisionRefSchema]);
const annotationTargetSchema = z.union([text, revisionRefSchema]);
export const annotationRefSchema = z.strictObject({
  instanceId: id,
  namespaceId: id,
  id,
  identifier: text,
});
const meaning = z.strictObject({
  label: text,
  description: text,
  aliases: z.array(text).optional(),
});
export const conceptRevisionViewSchema = z.strictObject({
  ...meaning.required().shape,
  ref: conceptRevisionRefSchema,
  currentRevision: conceptRevisionRefSchema,
  recordedAt: instantSchema,
});

const scope = z.strictObject({ namespace: namespaceSelectorSchema.optional() });
export const conceptRequests = {
  create: scope.extend(meaning.shape),
  read: scope.extend({ target: conceptTargetSchema }),
  list: scope.extend({ limit: z.int().positive().optional() }),
  find: scope.extend({ text, limit: z.int().positive().optional() }),
  revise: scope.extend({
    ...meaning.shape,
    target: conceptTargetSchema,
    expected: z.union([conceptExactSchema, ordinal]).optional(),
  }),
};

// The same proposal is accepted from people and from the writing task. The model's
// actual attachment keys are mapped to the frozen block keys at its boundary.
export const annotationProposalSchema = z.strictObject({
  concepts: z.array(
    z.strictObject({
      key,
      label: text,
      description: text,
      aliases: z.array(text).optional(),
      reuseKey: key.nullable().optional(),
    }),
  ),
  occurrences: z.array(z.strictObject({ key, concept: key, blocks: z.array(key).min(1) })),
  paths: z.array(z.strictObject({ key, label: text, occurrences: z.array(key).min(1) })),
});

export const annotationOccurrenceSchema = z.strictObject({
  key: occurrenceKey,
  conceptKey: key,
  selection: selectionSchema,
});
export const annotationPathSchema = z.strictObject({
  key,
  label: text,
  occurrenceKeys: z.array(occurrenceKey).min(1),
});
export const annotationViewSchema = z.strictObject({
  ref: annotationRefSchema,
  revision: revisionRefSchema,
  resultRef: artifactRefSchema,
  bodyRef: artifactRefSchema,
  parserProfile: text,
  recordedAt: instantSchema,
  active: z.boolean(),
  bindings: z.record(key, conceptRevisionViewSchema),
  occurrences: z.array(annotationOccurrenceSchema),
  paths: z.array(annotationPathSchema),
});
export const annotationCommitSchema = z.strictObject({
  annotation: annotationViewSchema,
  namespace: namespaceSchema,
  changed: z.boolean(),
});

const block = z.strictObject({ key, selection: selectionSchema });
export const annotationContextSchema = z.strictObject({
  revision: revisionRefSchema,
  bodyRef: artifactRefSchema,
  parserProfile: text,
  candidates: z.record(key, conceptRevisionRefSchema),
  blocks: z.array(block),
});
export const annotationProposalViewSchema = annotationContextSchema.extend({
  proposal: annotationProposalSchema,
  resultRef: artifactRefSchema,
});

export const annotationRequests = {
  propose: scope.extend({
    target: annotationTargetSchema,
    knownConcepts: z.record(key, conceptExactSchema).optional(),
    proposal: annotationProposalSchema.optional(),
    model: text.optional(),
  }),
  readProposal: z.strictObject({ result: artifactRefSchema }),
  adopt: scope.extend({
    target: annotationTargetSchema,
    result: artifactRefSchema,
    bindings: z.record(key, conceptExactSchema.nullable()).optional(),
    expectedActive: z.union([text, annotationRefSchema]).nullable().optional(),
    activate: z.boolean().optional(),
    historical: z.boolean().optional(),
  }),
  read: scope.extend({ target: z.union([text, annotationRefSchema]) }),
  capture: z.strictObject({
    namespace: namespaceRefSchema,
    revisions: z.array(revisionRefSchema),
    expectedGeneration: z.int().nonnegative().optional(),
  }),
};

export type ConceptRef = z.output<typeof conceptRefSchema>;
export type ConceptRevisionRef = z.output<typeof conceptRevisionRefSchema>;
export type ConceptRevisionView = z.output<typeof conceptRevisionViewSchema>;
export type ConceptTarget = z.output<typeof conceptTargetSchema>;
export type ConceptRequest<K extends keyof typeof conceptRequests> = z.input<
  (typeof conceptRequests)[K]
>;
export type AnnotationRef = z.output<typeof annotationRefSchema>;
export type AnnotationView = z.output<typeof annotationViewSchema>;
export type AnnotationCommit = z.output<typeof annotationCommitSchema>;
export type AnnotationProposal = z.output<typeof annotationProposalSchema>;
export type AnnotationProposalView = z.output<typeof annotationProposalViewSchema>;
export type AnnotationContext = z.output<typeof annotationContextSchema>;
export type AnnotationRequest<K extends keyof typeof annotationRequests> = z.input<
  (typeof annotationRequests)[K]
>;
