import { artifactRefSchema, selectionSchema, textRangeSchema } from "@themelios/core";
import { z } from "zod";
import {
  draftViewSchema,
  afterWriteSchema,
  feedbackAttachmentSchema,
  namespaceRefSchema,
  namespaceSelectorSchema,
  recordOutcomeSchema,
  revisionRefSchema,
  sourceBindingSchema,
  sourceChoiceSchema,
  writingIntents,
} from "../manuscripts/index.js";

const nonempty = z.string().min(1);
const exact = z.union([nonempty, revisionRefSchema]);
const changeKind = z.enum(["edit", "correction"]);
const writing = z.strictObject({
  namespace: namespaceSelectorSchema.optional(),
  sources: z.array(sourceChoiceSchema).optional(),
  model: nonempty.optional(),
  adoption: z.enum(["draft", "save"]).optional(),
  after: afterWriteSchema.optional(),
});
const newJournalMetadata = z.strictObject({
  title: nonempty.optional(),
  purpose: nonempty.optional(),
  author: nonempty.optional(),
  viewpoint: nonempty.optional(),
});
const newJournal = writing.extend(newJournalMetadata.shape);
const revision = writing.extend({
  ...feedbackAttachmentSchema.shape,
  base: exact,
  instruction: nonempty,
  changeKind: changeKind.optional(),
  reason: nonempty.optional(),
});
export const generateWritingRequestSchema = z.discriminatedUnion("intent", [
  newJournal.extend({
    intent: z.literal("new"),
    topic: nonempty.optional(),
    instruction: nonempty.optional(),
  }),
  revision.extend({ intent: z.literal("edit"), targets: z.array(textRangeSchema).min(1) }),
  revision.extend({ intent: z.literal("rewrite") }),
  newJournal.extend({
    intent: z.literal("reflection"),
    journals: z.array(exact).min(1),
    topic: nonempty,
    instruction: nonempty.optional(),
  }),
]);
export const draftFromResultRequestSchema = z.strictObject({ result: artifactRefSchema });
export const writingOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("no_material"), result: artifactRefSchema }),
  z.strictObject({ status: z.literal("draft"), result: artifactRefSchema, draft: draftViewSchema }),
  z.strictObject({
    status: z.literal("adopted"),
    result: artifactRefSchema,
    draft: draftViewSchema,
    record: recordOutcomeSchema,
  }),
]);

const targetSlot = z.strictObject({ kind: z.literal("target"), selection: selectionSchema });
const baseSlot = z.strictObject({ kind: z.literal("base"), selection: selectionSchema });
const citationSlot = z.strictObject({
  kind: z.literal("source"),
  key: nonempty,
  selection: selectionSchema,
});
export const writingContextSchema = newJournalMetadata.extend({
  ...feedbackAttachmentSchema.shape,
  intent: z.enum(writingIntents),
  namespace: namespaceRefSchema,
  base: revisionRefSchema.optional(),
  changeKind: changeKind.optional(),
  reason: nonempty.optional(),
  citations: z.array(sourceBindingSchema),
  slots: z.array(z.discriminatedUnion("kind", [targetSlot, baseSlot, citationSlot])),
});
export type WritingContext = z.output<typeof writingContextSchema>;
export type GenerateWritingRequest = z.input<typeof generateWritingRequestSchema>;
export type WritingOutcome = z.output<typeof writingOutcomeSchema>;

export const editProposalSchema = z.strictObject({
  edits: z.array(
    z.strictObject({
      target: nonempty.describe("The key identifying the supplied edit range, for example S1."),
      action: z.enum(["replace", "insert_before", "insert_after"]),
      before: nonempty.describe(
        "The original quotation or anchor copied exactly from the edit range.",
      ),
      after: z.string().describe("The replacement or inserted text."),
    }),
  ),
});
