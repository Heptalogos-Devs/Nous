import { artifactRefSchema, jsonSchema, rangeSchema, selectionSchema } from "@themelios/core";
import { temporalValueSchema, timePointSchema, timeRangeQuerySchema } from "@themelios/core/time";
import { modelNameSchema } from "@themelios/models";
import { z } from "zod";

const key = z.string().min(1).max(256);
export const collectionMode = z.enum([
  "lexical",
  "dense",
  "tagmemo",
  "rivermemo",
  "hybrid",
  "dtsc",
]);
const nativeConfig = z.record(z.string(), jsonSchema);
export const collectionNativeSettings = z.strictObject({
  build: nativeConfig.optional(),
  observe: nativeConfig.optional(),
  river: nativeConfig.optional(),
  dtsc: nativeConfig.optional(),
  thinking: nativeConfig.optional(),
  segment: nativeConfig.optional(),
});
const nonnegative = z.int().nonnegative();
const positive = z.int().positive();
const fraction = z.number().min(0).max(1);
const time = z.union([
  timePointSchema,
  z
    .strictObject({ domain_id: key, ticks: z.union([z.int(), z.string()]) })
    .transform(({ domain_id: domain, ticks }) =>
      timePointSchema.parse({ domain, ticks: String(ticks) }),
    ),
]);
const temporal = z.union([
  temporalValueSchema,
  time.transform((at) => ({ kind: "instant" as const, at })),
]);
const times = z.strictObject({
  occurred: temporal.optional(),
  observed: temporal.optional(),
  formed: temporal.optional(),
  recorded: temporal.optional(),
  validFrom: time.optional(),
  validUntil: time.optional(),
  valid: z
    .union([temporalValueSchema, z.strictObject({ start: time.optional(), end: time.optional() })])
    .optional(),
});
const sourceSelector = z.union([
  rangeSchema,
  z.strictObject({
    start_byte: nonnegative.optional(),
    end_byte: nonnegative.optional(),
    start_line: positive.optional(),
    end_line: positive.optional(),
    start_ms: nonnegative.optional(),
    end_ms: nonnegative.optional(),
    pages: z.array(positive).min(1).optional(),
  }),
]);
const source = z
  .strictObject({
    text: z.string().optional(),
    file: z.string().min(1).optional(),
    artifact: z.string().min(1).optional(),
    selector: sourceSelector.optional(),
  })
  .refine(
    ({ text, file, artifact }) =>
      [text, file, artifact].filter((value) => value !== undefined).length === 1,
    "Supply exactly one file, text, or artifact",
  );
const document = z.strictObject({
  key,
  input: source,
  title: key.nullish(),
  derived_from: z.array(key).default([]),
  evidence_group: key.nullish(),
  times: times.nullish(),
});
const content = z.strictObject({ document: key, selector: sourceSelector.optional() });
const path = z.strictObject({
  key,
  label: z.string().default(""),
  steps: z
    .array(
      z.strictObject({ concept: key, selections: z.array(sourceSelector).min(1).default([{}]) }),
    )
    .min(1),
});
const annotation = {
  concepts: z.array(key).nullish(),
  paths: z.array(path).max(16).nullish(),
  occurrences: z
    .array(z.strictObject({ key, concept: key, selections: z.array(sourceSelector).min(1) }))
    .default([]),
  annotation_ref: key.nullish(),
  annotation_concepts: z.record(key, key).default({}),
};
const exactCandidate = z.strictObject({
  kind: z.literal("exact").default("exact"),
  key,
  content,
  document: key,
  group_key: key.nullish(),
  ...annotation,
});
const documentCandidates = z.strictObject({
  kind: z.literal("document"),
  document: key,
  group_key: key,
  whole: z.boolean().default(true),
  local_layout: z
    .strictObject({ kind: z.literal("complete_blocks"), target_bytes: positive })
    .nullish(),
  ...annotation,
});
const concept = z.strictObject({
  key,
  label: key,
  description: z.string().min(1),
  aliases: z.array(key).default([]),
});
const association = z.strictObject({
  key,
  source: key,
  target: key,
  relation: key,
  directed: z.boolean(),
  strength: fraction,
  confidence: fraction,
  polarity: z.enum(["positive", "negative"]),
  support_group: key,
});
const support = z.strictObject({
  key,
  kind: z.enum(["source", "interpretation", "hypothesis", "imagination"]),
  required_sources: z.array(key).default([]),
  basis_refs: z.array(content).default([]),
  origin_ref: content.nullish(),
});
export const collectionManifest = z.strictObject({
  name: key,
  space: modelNameSchema.nullish(),
  documents: z.array(document).default([]),
  groups: z
    .array(z.strictObject({ key, document_key: key, title: key.nullish(), times: times.nullish() }))
    .default([]),
  concepts: z.array(concept).default([]),
  source_sequences: z
    .array(z.strictObject({ document: key, concepts: z.array(key), ordered: z.boolean() }))
    .default([]),
  candidates: z.array(z.union([exactCandidate, documentCandidates])).default([]),
  support_groups: z.array(support).default([]),
  associations: z.array(association).default([]),
});

export const collectionBuildInput = z.strictObject({
  manifest: collectionManifest,
  files: z.record(key, z.string().min(1)).optional(),
  model: modelNameSchema.optional(),
});
export const collectionLookupInput = z.strictObject({ snapshot: key });
export const collectionInspectInput = collectionLookupInput.extend({
  concepts: z.array(key).default([]),
});
export const collectionReadInput = collectionLookupInput.extend({
  candidate: key,
  sources: z.boolean().default(false),
});
export const collectionCleanupInput = z.strictObject({
  keepRecent: nonnegative.default(0),
  retain: z.array(key).default([]),
});

export const collectionContextFragment = z
  .strictObject({
    key,
    role: key,
    sequence: z.int(),
    text: z.string().optional(),
    content: z.strictObject({ artifact: key, selector: sourceSelector.optional() }).optional(),
    weight: z.number().nonnegative().default(1),
    time: times.optional(),
  })
  .refine(
    ({ text, content }) => (text === undefined) !== (content === undefined),
    "Supply context text or one content selection",
  );
const context = z.array(collectionContextFragment).max(256);
export const collectionSegmentInput = collectionLookupInput.extend({
  fragments: context,
  config: nativeConfig.optional(),
});
const timeRange = z.union([
  timeRangeQuerySchema,
  z
    .strictObject({
      start: time.nullish(),
      end: time.nullish(),
    })
    .transform((range, ctx) => {
      const domain = range.start?.domain ?? range.end?.domain;
      if (!domain) {
        ctx.addIssue({
          code: "custom",
          message: "A time range requires a domain or a known boundary",
        });
        return z.NEVER;
      }
      const boundary = (point: z.output<typeof time> | null | undefined) =>
        point ? { kind: "known" as const, point } : { kind: "unbounded" as const };
      const normalized = timeRangeQuerySchema.safeParse({
        domain,
        start: boundary(range.start),
        end: boundary(range.end),
      });
      if (!normalized.success) {
        ctx.addIssue({ code: "custom", message: "Invalid time interval" });
        return z.NEVER;
      }
      return normalized.data;
    }),
]);
export const collectionFilter = z.strictObject({
  candidate_keys: z.array(key).optional(),
  include_unknown: z.boolean().default(false),
  times: z
    .array(
      z.strictObject({
        axis: z.enum(["occurred", "observed", "formed", "valid", "recorded"]),
        range: timeRange,
      }),
    )
    .default([]),
});
export type CollectionFilter = z.output<typeof collectionFilter>;
export interface CollectionExpression {
  kind: "term" | "any" | "all";
  text: string;
  candidate_filter?: CollectionFilter | undefined;
  core_concepts: string[];
  prefer: string[];
  avoid: string[];
  limit?: number | undefined;
  sort?: string | undefined;
  children: CollectionExpression[];
}
const expression: z.ZodType<CollectionExpression> = z.lazy(() =>
  z
    .strictObject({
      kind: z.enum(["term", "any", "all"]),
      text: z.string().max(8_192).default(""),
      candidate_filter: collectionFilter.optional(),
      core_concepts: z.array(key).default([]),
      prefer: z.array(key).default([]),
      avoid: z.array(key).default([]),
      limit: positive.max(1_000).optional(),
      sort: key.optional(),
      children: z.array(expression).max(64).default([]),
    })
    .refine(({ children, kind }) => (kind === "term" ? !children.length : children.length > 0)),
);
const deliveryBudget = z.strictObject({
  amount: positive,
  unit: z.enum(["bytes", "characters", "tokens"]).default("characters"),
});
const externalVectorRef = z.strictObject({
  purpose: z.literal("query"),
  space: modelNameSchema,
  dimensions: positive,
  fingerprint: z.hash("sha256"),
  artifact: artifactRefSchema,
  index: nonnegative,
});
const candidatePool = z.strictObject({
  snapshot: key,
  rank_scope: z.enum(["candidate_lane", "grouped_lane"]).default("candidate_lane"),
  entries: z.array(
    z.strictObject({
      candidate: key,
      lanes: z.record(key, z.strictObject({ score: z.number(), rank: positive })).default({}),
    }),
  ),
});
export const collectionCue = z.strictObject({
  label: key,
  description: z.string().min(1),
  is_core: z.boolean().default(false),
});
const stages = z.array(
  z.strictObject({ name: key, candidates: z.array(key), top_k: positive.default(10) }),
);
export const collectionQueryInput = collectionLookupInput.extend({
  text: z.string().max(8_192).default(""),
  mode: collectionMode.optional(),
  context: context.default([]),
  core_concepts: z.array(key).default([]),
  cues: z.array(collectionCue).default([]),
  thinking_stages: stages.default([]),
  candidate_filter: collectionFilter.optional(),
  vector: externalVectorRef.optional(),
  candidate_pool: candidatePool.optional(),
  top_k: positive.max(1000).default(10),
  grouping: z.enum(["candidate", "document"]).default("candidate"),
  passages_per_group: positive.max(1000).default(1),
  include_trace: z.boolean().default(false),
  include_counterevidence: z.boolean().optional(),
  expression: expression.optional(),
  aspects: z.array(key).default([]),
  prefer: z.array(key).default([]),
  avoid: z.array(key).default([]),
  sort: key.optional(),
  delivery_budget: deliveryBudget.optional(),
  program: key.optional(),
  native: collectionNativeSettings.omit({ build: true, segment: true }).optional(),
  explore: z.boolean().default(false),
});

const collectionSnapshotRef = z.strictObject({
  instanceId: z.uuid(),
  id: z.hash("sha256"),
  identifier: key,
});
const resolvedDocument = z.strictObject({
  key,
  title: key.nullable(),
  origins: z.array(selectionSchema),
  text: selectionSchema,
  parents: z.array(key),
  group: key.nullable(),
  times: times.nullable(),
});
const resolvedPath = path.omit({ steps: true }).extend({
  steps: z
    .array(z.strictObject({ concept: key, selections: z.array(selectionSchema).min(1) }))
    .min(1),
});
const resolvedCandidate = z.strictObject({
  key,
  group: key,
  document: key,
  content_document: key,
  title: key.nullable(),
  selection: selectionSchema,
  paths: z.array(resolvedPath),
  concepts: z.array(key),
});
const space = z.strictObject({
  id: modelNameSchema,
  model: modelNameSchema,
  dimensions: positive,
  normalization: z.enum(["l2", "none"]),
  fingerprint: z.hash("sha256"),
});
export const collectionSummary = z.strictObject({
  snapshot: collectionSnapshotRef,
  collection: key,
  current: z.boolean(),
  createdAt: z.string(),
  space: space.nullable(),
  statistics: z.strictObject({
    documents: nonnegative,
    candidates: nonnegative,
    concepts: nonnegative,
    sourceRoots: nonnegative,
  }),
});
export const collectionData = z.strictObject({
  ...collectionSummary.omit({ current: true }).shape,
  documents: z.array(resolvedDocument),
  candidates: z.array(resolvedCandidate),
  concepts: z.array(concept),
  associations: z.array(association),
  support_groups: z.array(support),
  source_sequences: collectionManifest.shape.source_sequences,
  groups: collectionManifest.shape.groups,
  buildConfig: nativeConfig.optional(),
});
export const collectionReadResult = z.strictObject({
  snapshot: collectionSnapshotRef,
  candidate: resolvedCandidate,
  text: z.string(),
  origins: z.array(selectionSchema),
  sources: z.array(z.strictObject({ key, origins: z.array(selectionSchema) })).optional(),
});
export const collectionCleanupResult = z.strictObject({
  snapshots: z.array(collectionSnapshotRef),
});
export const collectionStatusResult = z.strictObject({ collections: z.array(collectionSummary) });
export const collectionSegmentResult = z.strictObject({
  snapshot: collectionSnapshotRef,
  dimensions: positive,
  segments: z.array(z.strictObject({ start: nonnegative, end: positive, fragments: z.array(key) })),
});
export const collectionInspectResult = collectionSummary.extend({
  capabilities: z.array(collectionMode),
  concepts: z.array(
    z.strictObject({ key, label: key, candidates: z.array(key), roots: z.array(key) }),
  ),
  edges: z.array(z.strictObject({ source: key, target: key, supportingDocuments: z.array(key) })),
  associations: collectionManifest.shape.associations,
});
const ranked = z.strictObject({
  candidate: key,
  group: key,
  title: key.nullable(),
  score: z.number(),
  lane: key,
  text: z.string(),
  selection: selectionSchema,
  origins: z.array(selectionSchema),
  channels: z.record(key, z.strictObject({ score: z.number(), rank: positive })),
  selectedPath: resolvedPath.optional(),
  scoredRanges: z.array(selectionSchema).optional(),
  supportContext: z
    .array(z.strictObject({ selection: selectionSchema, text: z.string() }))
    .optional(),
  sharedContext: z.array(selectionSchema).optional(),
  assessment: z
    .strictObject({ value: z.union([z.number(), z.string()]), scale: key, model: key })
    .optional(),
});
export const collectionQueryResult = z.strictObject({
  snapshot: collectionSnapshotRef,
  mode: collectionMode,
  query: z.string(),
  hits: z.array(ranked),
  program: key.optional(),
  programSelection: z.enum(["explicit", "default", "fallback"]).optional(),
  fallbackFrom: key.optional(),
  unavailableCapabilities: z.array(key).optional(),
  groups: z.array(
    z.strictObject({ key, title: key.nullable(), score: z.number(), passages: z.array(ranked) }),
  ),
  thinking: z
    .array(
      z.strictObject({
        name: key,
        selections: z.array(
          z.strictObject({
            candidate: key,
            score: z.number(),
            parents: z.array(key),
            relation: key,
            path: resolvedPath.optional(),
            route: z
              .strictObject({ from: key, to: key, hop: nonnegative, flow: z.number() })
              .optional(),
          }),
        ),
      }),
    )
    .optional(),
  thinkingUnavailable: z.enum(["records_missing", "no_grounded_route"]).optional(),
  counterevidence: z.array(association).optional(),
  branches: z.array(z.strictObject({ query: z.string(), candidates: z.array(key) })).optional(),
  trace: z
    .strictObject({
      lanes: z.array(key),
      allowed: nonnegative,
      recalled: nonnegative,
      fragments: z.array(key),
      core: z.array(key),
      concepts: z.array(z.strictObject({ key, energy: z.number() })).optional(),
      dtscFallback: key.optional(),
    })
    .optional(),
});

export type CollectionManifest = z.output<typeof collectionManifest>;
export type CollectionBuildInput = z.input<typeof collectionBuildInput>;
export type CollectionData = z.output<typeof collectionData>;
export type CollectionSummary = z.output<typeof collectionSummary>;
export type CollectionReader = z.output<typeof resolvedDocument>;
export type CollectionCandidate = z.output<typeof resolvedCandidate>;
export type CollectionQuery = z.output<typeof collectionQueryInput>;
export type CollectionQueryResult = z.output<typeof collectionQueryResult>;
export type CollectionPath = z.output<typeof resolvedPath>;
export type SourceSelector = z.output<typeof sourceSelector>;
export type CollectionContextFragment = z.output<typeof collectionContextFragment>;
export type CollectionCue = z.output<typeof collectionCue>;
