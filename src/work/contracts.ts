import { artifactRefSchema, instantSchema, selectionSchema } from "@themelios/core";
import { z } from "zod";
import {
  namespaceRefSchema,
  namespaceSchema,
  namespaceSelectorSchema,
} from "../manuscripts/index.js";

const text = z.string().min(1);
const identity = z.uuid();
const ordinal = z.int().positive();
const keys = z.string().min(1).max(128);
const selections = z.array(selectionSchema);
const decision = z.strictObject({
  key: keys,
  statement: text,
  state: z.enum(["active", "superseded", "withdrawn"]).default("active"),
  basis: selections.default([]),
});
const question = z.strictObject({
  key: keys,
  question: text,
  state: z.enum(["open", "resolved"]).default("open"),
  references: selections.default([]),
});
export const workStateSchema = z
  .strictObject({
    title: text,
    objective: text,
    focus: text.optional(),
    decisions: z.array(decision).default([]),
    questions: z.array(question).default([]),
    progress: z.string().default(""),
    blockers: z.array(text).default([]),
    active: selections.default([]),
    related: selections.default([]),
  })
  .superRefine((state, ctx) => {
    for (const name of ["decisions", "questions"] as const) {
      const items = state[name];
      if (new Set(items.map((item) => item.key)).size !== items.length) {
        ctx.addIssue({ code: "custom", path: [name], message: "Use each item key once." });
      }
    }
  });

const workRefSchema = z.strictObject({
  instanceId: identity,
  namespaceId: identity,
  id: identity,
  identifier: text,
});
export const workRevisionSchema = z.strictObject({
  work: workRefSchema,
  id: identity,
  ordinal,
  identifier: text,
});
const workExact = z.union([text, workRevisionSchema]);
const scoped = z.strictObject({ namespace: namespaceSelectorSchema.optional() });
export const workTargetSchema = z.union([workExact, workRefSchema]);
const target = scoped.extend({ target: workTargetSchema });
const change = target.extend({ expected: z.union([workExact, ordinal]).optional() });
export const workRequests = {
  create: scoped.extend({ state: workStateSchema, body: z.string().optional() }),
  read: target,
  history: target,
  revise: change.extend({ state: workStateSchema, body: z.string().optional() }),
  setActive: change.extend({ active: selections }),
  recordUse: scoped
    .extend({
      revision: workExact,
      purpose: text,
      decisionKey: keys.optional(),
      selections: selections.default([]),
      evidence: artifactRefSchema.optional(),
      ranks: z.array(ordinal).default([]),
      reading: artifactRefSchema.optional(),
    })
    .superRefine((request, ctx) => {
      if (!request.selections.length && !request.ranks.length) {
        ctx.addIssue({ code: "custom", message: "Name at least one selection actually used." });
      }
      if (request.ranks.length && request.evidence === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["evidence"],
          message: "Evidence ranks require a saved result.",
        });
      }
    }),
  uses: target.extend({ limit: z.int().min(1).max(200).default(20) }),
};

export const workViewSchema = z.strictObject({
  ref: workRefSchema,
  revision: workRevisionSchema,
  currentRevision: workRevisionSchema,
  namespace: namespaceSchema,
  state: workStateSchema,
  fields: z.record(text, selectionSchema),
  body: z.string(),
  artifact: artifactRefSchema,
  recordedAt: instantSchema,
});
export const workUseSchema = z.strictObject({
  id: identity,
  revision: workRevisionSchema,
  purpose: text,
  decisionKey: keys.optional(),
  selections,
  evidence: artifactRefSchema.optional(),
  ranks: z.array(ordinal),
  reading: artifactRefSchema.optional(),
  recordedAt: instantSchema,
});

export type WorkRequest<K extends keyof typeof workRequests> = z.input<(typeof workRequests)[K]>;
export type WorkRef = z.output<typeof workRefSchema>;
export type WorkRevision = z.output<typeof workRevisionSchema>;
export type WorkState = z.output<typeof workStateSchema>;
export type WorkView = z.output<typeof workViewSchema>;
export type WorkUse = z.output<typeof workUseSchema>;

export const maxWorkContextBytes = 2_800;
const contextualSelection = z.strictObject({ text, selection: selectionSchema });
export const workQueryContextSchema = z.strictObject({
  work: workRevisionSchema,
  namespace: namespaceRefSchema,
  fields: z.array(contextualSelection.extend({ key: keys })).max(6),
  active: z.array(contextualSelection).max(3),
});
export type WorkQueryContext = z.output<typeof workQueryContextSchema>;
export type WorkTarget = z.input<typeof workTargetSchema>;
