import {
  artifactRefSchema,
  errorInfoSchema,
  instantSchema,
  selectionSchema,
  textRangeSchema,
  timePointSchema,
} from "@themelios/core";
import { artifactInfoSchema } from "@themelios/content";
import { z } from "zod";

export const manuscriptKinds = ["note", "journal"] as const;
export const sourceUsages = ["reference", "current_basis", "inspiration"] as const;
export const writingIntents = ["new", "edit", "rewrite", "reflection"] as const;
export const changeKinds = ["edit", "correction"] as const;

const nonempty = z.string().min(1);
const id = z.uuid();
const name = nonempty
  .trim()
  .min(1)
  .refine((value) => !id.safeParse(value).success, {
    message: "A namespace name cannot be an ID",
  });
const ordinal = z.int().positive();
const writeKey = nonempty.max(200);
const manuscriptKind = z.enum(manuscriptKinds);
const sourceUsage = z.enum(sourceUsages);
const changeKind = z.enum(changeKinds);
const sourceKey = z.string().regex(/^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/);

export const namespaceRefSchema = z.strictObject({ instanceId: id, id });
export const namespaceSchema = z.strictObject({
  ref: namespaceRefSchema,
  name,
  generation: z.int().nonnegative(),
});
export const namespaceSelectorSchema = z.union([nonempty, namespaceRefSchema]);
const recordRefSchema = z.strictObject({
  instanceId: id,
  namespaceId: id,
  id,
  identifier: nonempty,
  kind: manuscriptKind,
});
export const revisionRefSchema = z.strictObject({
  record: recordRefSchema,
  id,
  ordinal,
  identifier: nonempty,
});
const draftRefSchema = z.strictObject({
  instanceId: id,
  namespaceId: id,
  id,
  identifier: nonempty,
});
export const recordTargetSchema = z.union([nonempty, recordRefSchema, revisionRefSchema]);
const draftTargetSchema = z.union([nonempty, draftRefSchema]);
const expectedRevisionSchema = z.union([nonempty, ordinal, revisionRefSchema]);
const revisionSelectionSchema = z.strictObject({
  revision: revisionRefSchema,
  selections: z.array(selectionSchema).min(1),
});
const selectionGroupSchema = z.strictObject({ selections: z.array(selectionSchema).min(1) });
export const sourceChoiceSchema = z.strictObject({
  target: z.union([
    recordTargetSchema,
    selectionSchema,
    revisionSelectionSchema,
    selectionGroupSchema,
  ]),
  key: sourceKey.optional(),
  name: nonempty.optional(),
  usage: sourceUsage.optional(),
});
export const sourceBindingSchema = z.strictObject({
  key: sourceKey,
  selections: z.array(selectionSchema).min(1),
  ownerRevision: revisionRefSchema.optional(),
  usage: sourceUsage,
  name: nonempty.optional(),
});
const sourceChangesSchema = z.strictObject({
  preserve: z.boolean().optional(),
  add: z.array(sourceChoiceSchema).optional(),
  remove: z.array(sourceKey).optional(),
});
const sourceView = z.strictObject({
  selection: selectionSchema,
  info: artifactInfoSchema,
  text: z.string().optional(),
});
const sourceData = {
  citations: z.array(sourceBindingSchema),
  sourceViews: z.record(sourceKey, z.array(sourceView)),
};
const temporalFields = z.strictObject({
  formed: timePointSchema.optional(),
  occurred: timePointSchema.optional(),
  observed: timePointSchema.optional(),
  validFrom: timePointSchema.optional(),
  validUntil: timePointSchema.optional(),
});
const metadata = z.strictObject({
  title: nonempty.nullable().optional(),
  purpose: nonempty.nullable().optional(),
  author: nonempty.nullable().optional(),
  viewpoint: nonempty.nullable().optional(),
  times: temporalFields.optional(),
});
const storedMetadata = metadata.extend({
  title: nonempty.nullable(),
  titleSource: z.enum(["user", "heading", "none"]),
  purpose: nonempty.nullable(),
  author: nonempty.nullable(),
  viewpoint: nonempty.nullable(),
  times: temporalFields.required({ formed: true }),
});
const body = z.union([z.string(), selectionSchema]);
export const afterWriteSchema = z.strictObject({
  annotation: z.enum(["skip", "run"]).optional(),
  refresh: z.enum(["defer", "run"]).optional(),
  annotationModel: nonempty.optional(),
  embeddingModel: nonempty.optional(),
  execution: z.enum(["wait", "background"]).optional(),
});
const afterStep = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("not_requested") }),
  z.strictObject({ status: z.literal("started") }),
  z.strictObject({
    status: z.literal("completed"),
    ref: nonempty.optional(),
    records: z.int().nonnegative().optional(),
    embedded: z.int().nonnegative().optional(),
  }),
  z.strictObject({ status: z.literal("failed"), issue: errorInfoSchema }),
]);
export const manuscriptMaintenanceSchema = z.strictObject({
  annotation: afterStep,
  refresh: afterStep,
  job: z.uuid().optional(),
});
export const feedbackAttachmentSchema = z.strictObject({
  feedbackRefs: z.array(nonempty).optional(),
  feedbackMappings: z.record(nonempty, nonempty).optional(),
});
const scoped = z.strictObject({ namespace: namespaceSelectorSchema.optional() });
const readTarget = scoped.extend({ target: recordTargetSchema });
const mutation = readTarget.extend({ expected: expectedRevisionSchema.optional() });
const metadataChange = mutation.extend({
  ...metadata.shape,
  sourceChanges: sourceChangesSchema.optional(),
  reason: nonempty.optional(),
  changeKind: changeKind.optional(),
  writeKey: writeKey.optional(),
  ...feedbackAttachmentSchema.shape,
  after: afterWriteSchema.optional(),
});
const createRecord = scoped.extend({
  ...metadata.shape,
  body,
  sources: z.array(sourceChoiceSchema).optional(),
  after: afterWriteSchema.optional(),
});
const draftTarget = scoped.extend({ draft: draftTargetSchema });
const textChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("replace_selection"),
    selection: selectionSchema,
    expectedText: z.string(),
    replacement: z.string(),
  }),
  z.strictObject({
    action: z.literal("replace_quote"),
    scope: selectionSchema,
    before: nonempty,
    after: z.string(),
  }),
  z.strictObject({
    action: z.literal("insert_before"),
    scope: selectionSchema,
    anchor: nonempty,
    text: z.string(),
  }),
  z.strictObject({
    action: z.literal("insert_after"),
    scope: selectionSchema,
    anchor: nonempty,
    text: z.string(),
  }),
]);

export const manuscriptRequests = {
  listNamespaces: z.strictObject({}),
  createNamespace: z.strictObject({ name }),
  renameNamespace: z.strictObject({ namespace: namespaceSelectorSchema, name }),
  selectNamespace: z.strictObject({ namespace: namespaceSelectorSchema }),
  resolveNamespace: scoped,
  addNote: createRecord.extend({ remember: z.boolean().optional() }),
  createJournal: createRecord,
  read: readTarget.extend({ range: textRangeSchema.optional(), sources: z.boolean().optional() }),
  list: scoped.extend({
    kind: manuscriptKind.optional(),
    archived: z.boolean().optional(),
    limit: z.int().positive().optional(),
    offset: z.int().nonnegative().optional(),
  }),
  replace: metadataChange.extend({ body }),
  apply: metadataChange.extend({ changes: z.array(textChangeSchema) }),
  history: readTarget,
  diff: scoped.extend({ left: recordTargetSchema, right: recordTargetSchema }),
  archive: mutation,
  restore: mutation,
  setRecall: mutation.extend({ enabled: z.boolean() }),
  capture: scoped.extend({ includeReview: z.boolean().optional() }),
  prepareSources: scoped.extend({
    sources: z.array(sourceChoiceSchema),
    reserved: z.array(sourceKey).optional(),
    prefix: z.enum(["S", "N"]).optional(),
  }),
  createDraft: createRecord.omit({ after: true }).extend({
    intent: z.enum(writingIntents).optional(),
    base: z.union([nonempty, revisionRefSchema]).optional(),
    resultRef: artifactRefSchema.optional(),
    changeKind: changeKind.optional(),
    reason: nonempty.optional(),
    writeKey: writeKey.optional(),
    ...feedbackAttachmentSchema.shape,
  }),
  readDraft: draftTarget.extend({ sources: z.boolean().optional() }),
  reviseDraft: draftTarget.extend({
    body,
    sourceChanges: sourceChangesSchema.optional(),
    writeKey: writeKey.optional(),
  }),
  adoptDraft: draftTarget.extend({
    title: nonempty.optional(),
    fork: z.boolean().optional(),
    after: afterWriteSchema.optional(),
  }),
};

export const recordOutcomeSchema = z.strictObject({
  ref: recordRefSchema,
  revision: revisionRefSchema,
  namespace: namespaceSchema,
  title: storedMetadata.shape.title,
  changed: z.boolean(),
  archived: z.boolean(),
  remember: z.boolean(),
  inRecall: z.boolean(),
  maintenance: manuscriptMaintenanceSchema.optional(),
});
export const revisionSummarySchema = recordOutcomeSchema
  .omit({ changed: true, maintenance: true })
  .extend({
    ...storedMetadata.shape,
    revision: revisionRefSchema,
    currentRevision: revisionRefSchema,
    parent: revisionRefSchema.optional(),
    bodyRef: artifactRefSchema,
    committedGeneration: z.int().nonnegative(),
    recordedAt: instantSchema,
    changeKind: z.enum(["create", ...changeKinds]),
    reason: nonempty.optional(),
    resultRef: artifactRefSchema.optional(),
    needsReview: z.boolean(),
    citations: sourceData.citations,
  });
export const recordViewSchema = revisionSummarySchema.extend({
  ...sourceData,
  body: z.string(),
  selection: revisionSelectionSchema,
});
export const draftViewSchema = storedMetadata.extend({
  ...sourceData,
  ...feedbackAttachmentSchema.shape,
  ref: draftRefSchema,
  body: z.string(),
  bodyRef: artifactRefSchema,
  intent: z.enum(writingIntents),
  changeKind,
  reason: nonempty.optional(),
  base: revisionRefSchema.optional(),
  parent: draftRefSchema.optional(),
  resultRef: artifactRefSchema.optional(),
  compositionResultRef: artifactRefSchema.optional(),
  adoptedRevision: revisionRefSchema.optional(),
  recordedAt: instantSchema,
  diff: z.string().optional(),
});
export const revisionDiffSchema = z.strictObject({
  left: revisionRefSchema,
  right: revisionRefSchema,
  unified: z.string(),
});

export type ManuscriptRequest<K extends keyof typeof manuscriptRequests> = z.input<
  (typeof manuscriptRequests)[K]
>;
export type Namespace = z.output<typeof namespaceSchema>;
export type NamespaceRef = z.output<typeof namespaceRefSchema>;
export type NamespaceSelector = z.output<typeof namespaceSelectorSchema>;
export type RecordRef = z.output<typeof recordRefSchema>;
export type DraftRef = z.output<typeof draftRefSchema>;
export type RevisionRef = z.output<typeof revisionRefSchema>;
export type RecordTarget = z.output<typeof recordTargetSchema>;
export type ExpectedRevision = z.output<typeof expectedRevisionSchema>;
export type SourceChoice = z.output<typeof sourceChoiceSchema>;
export type SourceBinding = z.output<typeof sourceBindingSchema>;
export type SourceChanges = z.output<typeof sourceChangesSchema>;
export type SourceViews = z.output<typeof recordViewSchema>["sourceViews"];
export type ManuscriptBody = z.output<typeof body>;
export type ManuscriptMetadataInput = z.output<typeof metadata>;
export type ManuscriptMetadata = z.output<typeof storedMetadata>;
export type TextChange = z.output<typeof textChangeSchema>;
export type RecordOutcome = z.output<typeof recordOutcomeSchema>;
export type RevisionSummary = z.output<typeof revisionSummarySchema>;
export type RecordView = z.output<typeof recordViewSchema>;
export type DraftView = z.output<typeof draftViewSchema>;
export type RevisionDiff = z.output<typeof revisionDiffSchema>;
export type AfterWrite = z.input<typeof afterWriteSchema>;
export type ManuscriptMaintenanceOutcome = z.output<typeof manuscriptMaintenanceSchema>;
export type FeedbackAttachment = z.output<typeof feedbackAttachmentSchema>;
export { storedMetadata as manuscriptMetadataSchema };
