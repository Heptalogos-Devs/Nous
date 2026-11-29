import {
  artifactRefSchema,
  instantSchema,
  selectionSchema,
  textRangeSchema,
} from "@themelios/core";
import { z } from "zod";
import {
  namespaceRefSchema,
  namespaceSelectorSchema,
  revisionRefSchema,
} from "../manuscripts/index.js";

const text = z.string().min(1);
const category = z.enum(["usefulness", "agreement", "accuracy", "retrieval"]);
const value = z.enum(["positive", "negative", "neutral"]);
const evidence = z.strictObject({
  kind: z.literal("evidence"),
  ref: artifactRefSchema,
  rank: z.int().positive().optional(),
});
const revision = z.strictObject({
  kind: z.literal("revision"),
  revision: z.union([text, revisionRefSchema]),
  range: textRangeSchema.optional(),
});
const feedbackTarget = z.discriminatedUnion("kind", [
  revision
    .extend({ revision: revisionRefSchema })
    .omit({ range: true })
    .extend({ selection: selectionSchema }),
  evidence,
]);
const ordinaryAction = z.enum(["acknowledged", "dismissed", "deferred"]);
const status = ordinaryAction.or(z.literal("applied"));
const resolution = z.strictObject({
  action: status,
  note: text.optional(),
  actor: text.optional(),
  appliedRevision: revisionRefSchema.optional(),
  at: instantSchema,
});

export const feedbackRequests = {
  record: z.strictObject({
    target: z.discriminatedUnion("kind", [revision, evidence]),
    namespace: namespaceSelectorSchema.optional(),
    category,
    value: value.default("neutral"),
    comment: text.optional(),
    author: text.optional(),
  }),
  read: z.strictObject({ ref: text, namespace: namespaceSelectorSchema.optional() }),
  list: z.strictObject({
    namespace: namespaceSelectorSchema.optional(),
    category: category.optional(),
    limit: z.int().min(1).max(200).default(50),
  }),
  resolve: z.strictObject({
    ref: text,
    namespace: namespaceSelectorSchema.optional(),
    action: ordinaryAction,
    note: text.optional(),
    actor: text.optional(),
  }),
};

export const feedbackViewSchema = z.strictObject({
  ref: text,
  namespace: namespaceRefSchema,
  target: feedbackTarget,
  category,
  value,
  comment: text.optional(),
  author: text.optional(),
  recordedAt: instantSchema,
  resolution: resolution.optional(),
});
export type FeedbackRequest<K extends keyof typeof feedbackRequests> = z.input<
  (typeof feedbackRequests)[K]
>;
export type FeedbackView = z.output<typeof feedbackViewSchema>;
export type FeedbackTarget = z.output<typeof feedbackTarget>;
export type FeedbackResolution = z.output<typeof resolution>;
