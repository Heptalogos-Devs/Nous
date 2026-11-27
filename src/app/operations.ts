import { standardOperations, type ApplicationApi } from "@themelios/application";
import {
  createOperationDirectory,
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import { z } from "zod";
import {
  afterWriteSchema,
  createRecordSchema,
  diffSchema,
  historySchema,
  listRecordSchema,
  namespaceNameSchema,
  namespaceRenameSchema,
  patchRecordSchema,
  readRecordSchema,
  readResultSchema,
  recallSchema,
  replaceRecordSchema,
  stateChangeSchema,
  writeResultSchema,
} from "../cognition/contracts.ts";
import { rangeSchema } from "@themelios/core";
import type { NousApi } from "./module.ts";

const define = defineOperation<NousApi>();
const namespaceView = z.strictObject({
  identifier: z.string(),
  name: z.string(),
  generation: z.string(),
});
const listed = z.strictObject({
  record: z.string(),
  ref: z.string(),
  kind: z.enum(["note", "journal"]),
  title: z.string().optional(),
  ordinal: z.int().positive(),
  recall: z.boolean(),
  archived: z.boolean(),
});
const history = z.array(
  z.strictObject({
    ordinal: z.int().positive(),
    ref: z.string(),
    revision: z.string(),
    recordedAt: z.string(),
    title: z.string().optional(),
  }),
);
const diff = z.strictObject({
  from: z.string(),
  to: z.string(),
  hunks: z.array(
    z.strictObject({
      beforeLine: z.int().positive(),
      afterLine: z.int().positive(),
      removed: z.array(z.string()),
      added: z.array(z.string()),
    }),
  ),
});

function saved(locale: string, ref: string, changed: boolean): string {
  if (locale.startsWith("zh")) return changed ? `已保存 ${ref}` : `没有变化 ${ref}`;
  return changed ? `Saved ${ref}` : `Unchanged ${ref}`;
}

export function nousOperations(): readonly AnyOperation<NousApi>[] {
  return [
    define({
      id: "namespace.create",
      description: "Create a namespace. Its name can change later; its identifier does not.",
      permission: standardPermission.write,
      input: namespaceNameSchema,
      output: namespaceView,
      http: [{ method: "POST", path: "/namespaces", status: 201 }],
      execute: (app, input, ctx) => app.records.createNamespace(input.name, ctx.options),
    }),
    define({
      id: "namespace.list",
      description: "List namespaces.",
      permission: standardPermission.read,
      input: z.strictObject({}),
      output: z.array(namespaceView),
      mcp: { readOnlyHint: true, idempotentHint: true },
      http: [{ method: "GET", path: "/namespaces" }],
      execute: (app, _input, ctx) => app.records.listNamespaces(ctx.options),
    }),
    define({
      id: "namespace.rename",
      description: "Rename a namespace without changing its identity.",
      permission: standardPermission.write,
      input: namespaceRenameSchema,
      output: namespaceView,
      http: [{ method: "POST", path: "/namespaces/rename" }],
      execute: (app, input, ctx) =>
        app.records.renameNamespace(input.target, input.name, ctx.options),
    }),
    define({
      id: "namespace.select",
      description: "Select the default namespace for later commands.",
      permission: standardPermission.write,
      input: namespaceNameSchema,
      output: namespaceView,
      http: [{ method: "POST", path: "/namespaces/select" }],
      execute: (app, input, ctx) => app.records.selectNamespace(input.name, ctx.options),
    }),
    ...(["note", "journal"] as const).flatMap((kind) => [
      define({
        id: `${kind === "note" ? "note.add" : "journal.create"}`,
        description: kind === "note" ? "Save a note." : "Save a journal.",
        permission: standardPermission.write,
        input: createRecordSchema,
        output: writeResultSchema,
        http: [{ method: "POST", path: `/${kind}s`, status: 201 }],
        present: (output, _app, ctx) => saved(ctx.locale, output.revision.ref, output.changed),
        execute: (app, input, ctx) => app.records.create(kind, input, ctx.options),
      }),
      define({
        id: `${kind}.replace`,
        description: `Replace the full text of a ${kind}.`,
        permission: standardPermission.write,
        input: replaceRecordSchema,
        output: writeResultSchema,
        http: [{ method: "POST", path: `/${kind}s/replace` }],
        present: (output, _app, ctx) => saved(ctx.locale, output.revision.ref, output.changed),
        execute: (app, input, ctx) => app.records.replace(kind, input, ctx.options),
      }),
      define({
        id: `${kind}.patch`,
        description: `Apply exact UTF-8 edits to a ${kind}.`,
        permission: standardPermission.write,
        input: patchRecordSchema,
        output: writeResultSchema,
        http: [{ method: "POST", path: `/${kind}s/patch` }],
        present: (output, _app, ctx) => saved(ctx.locale, output.revision.ref, output.changed),
        execute: (app, input, ctx) => app.records.patch(kind, input, ctx.options),
      }),
      define({
        id: `${kind}.read`,
        description: `Read a ${kind} at its current or exact revision.`,
        permission: standardPermission.read,
        input: readRecordSchema,
        output: readResultSchema,
        mcp: { readOnlyHint: true },
        http: [{ method: "POST", path: `/${kind}s/read` }],
        present: (output) => output.body,
        execute: (app, input, ctx) => app.records.read(input, ctx.options),
      }),
      define({
        id: `${kind}.list`,
        description: `List ${kind}s in a namespace.`,
        permission: standardPermission.read,
        input: listRecordSchema,
        output: z.array(listed),
        mcp: { readOnlyHint: true, idempotentHint: true },
        http: [{ method: "GET", path: `/${kind}s`, queryStrings: ["namespace", "limit"] }],
        execute: (app, input, ctx) => app.records.list(kind, input, ctx.options),
      }),
      define({
        id: `${kind}.history`,
        description: `List revisions of a ${kind}.`,
        permission: standardPermission.read,
        input: historySchema,
        output: history,
        mcp: { readOnlyHint: true, idempotentHint: true },
        http: [{ method: "POST", path: `/${kind}s/history` }],
        execute: (app, input, ctx) => app.records.history(input, ctx.options),
      }),
      define({
        id: `${kind}.diff`,
        description: `Show the text difference between two revisions of a ${kind}.`,
        permission: standardPermission.read,
        input: diffSchema,
        output: diff,
        mcp: { readOnlyHint: true, idempotentHint: true },
        http: [{ method: "POST", path: `/${kind}s/diff` }],
        execute: (app, input, ctx) => app.records.diff(input, ctx.options),
      }),
      define({
        id: `${kind}.archive`,
        description: `Archive a ${kind}.`,
        permission: standardPermission.write,
        input: stateChangeSchema,
        output: writeResultSchema,
        http: [{ method: "POST", path: `/${kind}s/archive` }],
        execute: (app, input, ctx) =>
          app.records.setState(input, (row) => ({ recall: row.recall, archived: 1 }), ctx.options),
      }),
      define({
        id: `${kind}.restore`,
        description: `Restore an archived ${kind}.`,
        permission: standardPermission.write,
        input: stateChangeSchema,
        output: writeResultSchema,
        http: [{ method: "POST", path: `/${kind}s/restore` }],
        execute: (app, input, ctx) =>
          app.records.setState(input, (row) => ({ recall: row.recall, archived: 0 }), ctx.options),
      }),
    ]),
    define({
      id: "note.recall",
      description: "Change whether a note or journal is eligible for recall.",
      permission: standardPermission.write,
      input: recallSchema,
      output: writeResultSchema,
      http: [{ method: "POST", path: "/notes/recall" }],
      execute: (app, input, ctx) =>
        app.records.setState(
          input,
          (row) => ({ recall: input.recall ? 1 : 0, archived: row.archived }),
          ctx.options,
        ),
    }),
    define({
      id: "concept.add",
      description: "Create a concept and its first meaning.",
      permission: standardPermission.write,
      input: z.strictObject({
        namespace: z.string().min(1).optional(),
        statement: z.string().min(1),
      }),
      output: z.strictObject({
        concept: z.string(),
        sense: z.string(),
        ordinal: z.int().positive(),
        statement: z.string(),
        namespace: z.string(),
      }),
      http: [{ method: "POST", path: "/concepts", status: 201 }],
      execute: (app, input, ctx) => app.concepts.create(input, ctx.options),
    }),
    define({
      id: "concept.revise",
      description: "Add a new meaning without changing annotations that cite an older meaning.",
      permission: standardPermission.write,
      input: z.strictObject({
        target: z.string().min(1),
        statement: z.string().min(1),
        namespace: z.string().min(1).optional(),
      }),
      output: z.strictObject({
        concept: z.string(),
        sense: z.string(),
        ordinal: z.int().positive(),
        statement: z.string(),
        namespace: z.string(),
      }),
      http: [{ method: "POST", path: "/concepts/revise" }],
      execute: (app, input, ctx) => app.concepts.revise(input, ctx.options),
    }),
    define({
      id: "concept.read",
      description: "Read the current meaning of a concept.",
      permission: standardPermission.read,
      input: z.strictObject({
        target: z.string().min(1),
        namespace: z.string().min(1).optional(),
      }),
      output: z.strictObject({
        concept: z.string(),
        sense: z.string(),
        ordinal: z.int().positive(),
        statement: z.string(),
        namespace: z.string(),
      }),
      mcp: { readOnlyHint: true, idempotentHint: true },
      http: [{ method: "POST", path: "/concepts/read" }],
      execute: (app, input, ctx) => app.concepts.read(input, ctx.options),
    }),
    define({
      id: "annotation.adopt",
      description: "Bind a concept meaning to an exact span of a manuscript revision.",
      permission: standardPermission.write,
      input: z.strictObject({
        target: z.string().min(1),
        range: rangeSchema,
        concept: z.string().min(1),
        sense: z.int().positive().optional(),
        namespace: z.string().min(1).optional(),
      }),
      output: z.strictObject({
        annotation: z.string(),
        concept: z.string(),
        sense: z.string(),
        senseOrdinal: z.int().positive(),
        record: z.string(),
        revision: z.string(),
        range: rangeSchema,
        active: z.boolean(),
      }),
      http: [{ method: "POST", path: "/annotations", status: 201 }],
      execute: (app, input, ctx) => app.concepts.annotate(input, ctx.options),
    }),
    define({
      id: "annotation.read",
      description: "Read annotations on one manuscript revision.",
      permission: standardPermission.read,
      input: z.strictObject({ target: z.string().min(1) }),
      output: z.array(
        z.strictObject({
          annotation: z.string(),
          concept: z.string(),
          sense: z.string(),
          senseOrdinal: z.int().positive(),
          record: z.string(),
          revision: z.string(),
          range: rangeSchema,
          active: z.boolean(),
        }),
      ),
      mcp: { readOnlyHint: true, idempotentHint: true },
      http: [{ method: "POST", path: "/annotations/read" }],
      execute: (app, input, ctx) => app.concepts.readAnnotations(input, ctx.options),
    }),
    define({
      id: "feedback.record",
      description: "Record an evaluation of an exact manuscript revision.",
      permission: standardPermission.write,
      input: z.strictObject({
        target: z.string().min(1),
        category: z.string().min(1),
        opinion: z.string().min(1).optional(),
      }),
      output: z.strictObject({
        feedback: z.string(),
        category: z.string(),
        opinion: z.string().optional(),
        target: z.string(),
        status: z.enum(["recorded", "resolved"]),
        needsReview: z.boolean(),
        correction: z.string().optional(),
      }),
      http: [{ method: "POST", path: "/feedback", status: 201 }],
      execute: (app, input, ctx) => app.feedback.record(input, ctx.options),
    }),
    define({
      id: "feedback.read",
      description: "Read one feedback record, including whether its basis is stale.",
      permission: standardPermission.read,
      input: z.strictObject({ target: z.string().min(1) }),
      output: z.strictObject({
        feedback: z.string(),
        category: z.string(),
        opinion: z.string().optional(),
        target: z.string(),
        status: z.enum(["recorded", "resolved"]),
        needsReview: z.boolean(),
        correction: z.string().optional(),
      }),
      mcp: { readOnlyHint: true },
      http: [{ method: "POST", path: "/feedback/read" }],
      execute: (app, input, ctx) => app.feedback.read(input, ctx.options),
    }),
    define({
      id: "feedback.resolve",
      description: "Mark feedback resolved by an exact correction revision.",
      permission: standardPermission.write,
      input: z.strictObject({
        feedback: z.string().min(1),
        revision: z.string().min(1),
      }),
      output: z.strictObject({
        feedback: z.string(),
        category: z.string(),
        opinion: z.string().optional(),
        target: z.string(),
        status: z.enum(["recorded", "resolved"]),
        needsReview: z.boolean(),
        correction: z.string().optional(),
      }),
      http: [{ method: "POST", path: "/feedback/resolve" }],
      execute: (app, input, ctx) => app.feedback.resolve(input, ctx.options),
    }),
    define({
      id: "query.lexical",
      description: "Find current recall manuscripts by Chinese and English terms.",
      permission: standardPermission.read,
      input: z.strictObject({
        text: z.string().min(1),
        namespace: z.string().min(1).optional(),
        limit: z.int().min(1).max(100).optional(),
      }),
      output: z.array(
        z.strictObject({
          record: z.string(),
          ref: z.string(),
          title: z.string().optional(),
          body: z.string(),
        }),
      ),
      mcp: { readOnlyHint: true },
      http: [{ method: "POST", path: "/query/lexical" }],
      execute: (app, input, ctx) => app.lexical.search(input, ctx.options),
    }),
    define({
      id: "embedding.adopt",
      description: "Save a document vector for one exact revision. The same input keeps the first vector.",
      permission: standardPermission.write,
      input: z.strictObject({
        target: z.string().min(1),
        namespace: z.string().min(1).optional(),
        space: z.string().min(1),
        model: z.string().min(1),
        vector: z.array(z.number().finite()).min(1).max(16384),
      }),
      output: z.strictObject({
        inputKey: z.string(),
        record: z.string(),
        ref: z.string(),
        dimension: z.int().positive(),
        created: z.boolean(),
      }),
      http: [{ method: "POST", path: "/embeddings", status: 201 }],
      execute: async (app, input, ctx) => {
        const read = await app.records.read(
          {
            target: input.target,
            ...(input.namespace ? { namespace: input.namespace } : {}),
          },
          ctx.options,
        );
        const saved = await app.semantic.vectors.adopt(
          {
            space: input.space,
            revision: read.revision,
            vector: Float32Array.from(input.vector),
            model: input.model,
          },
          ctx.options,
        );
        return {
          ...saved,
          record: read.record,
          ref: read.ref,
          dimension: input.vector.length,
        };
      },
    }),
    define({
      id: "query.semantic",
      description: "Rank current recall manuscripts in one embedding space with Nexus cosine.",
      permission: standardPermission.read,
      input: z.strictObject({
        space: z.string().min(1),
        namespace: z.string().min(1).optional(),
        vector: z.array(z.number().finite()).min(1).max(16384),
        limit: z.int().min(1).max(100).optional(),
      }),
      output: z.array(
        z.strictObject({
          record: z.string(),
          ref: z.string(),
          value: z.number(),
          title: z.string().optional(),
          body: z.string(),
        }),
      ),
      mcp: { readOnlyHint: true },
      http: [{ method: "POST", path: "/query/semantic" }],
      execute: (app, input, ctx) =>
        app.semantic.search(
          {
            space: input.space,
            vector: Float32Array.from(input.vector),
            ...(input.namespace ? { namespace: input.namespace } : {}),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          },
          ctx.options,
        ),
    }),
    define({
      id: "edit.begin",
      description: "Write the current manuscript into a recovery file before an external edit.",
      permission: standardPermission.write,
      input: z.strictObject({
        kind: z.enum(["note", "journal"]),
        target: z.string().min(1),
        namespace: z.string().min(1).optional(),
        afterWrite: afterWriteSchema,
      }),
      output: z.strictObject({
        session: z.string(),
        file: z.string(),
        target: z.string(),
        expected: z.string(),
        kind: z.enum(["note", "journal"]),
        command: z.string().optional(),
      }),
      http: [{ method: "POST", path: "/edits", status: 201 }],
      present: (output) => output.file,
      execute: (app, input, ctx) => app.editor.begin(input, ctx.options),
    }),
    define({
      id: "edit.commit",
      description: "Save a recovery file onto its original revision, or confirm a save that already landed.",
      permission: standardPermission.write,
      input: z.strictObject({
        session: z.string().min(1),
        kind: z.enum(["note", "journal"]).optional(),
      }),
      output: writeResultSchema,
      http: [{ method: "POST", path: "/edits/commit" }],
      present: (output, _app, ctx) => saved(ctx.locale, output.revision.ref, output.changed),
      execute: (app, input, ctx) => app.editor.commit(input, ctx.options),
    }),
    define({
      id: "edit.finish",
      description: "Remove a recovery file after its text is the current manuscript.",
      permission: standardPermission.write,
      input: z.strictObject({ session: z.string().min(1) }),
      output: z.strictObject({ cleared: z.boolean() }),
      http: [{ method: "POST", path: "/edits/finish" }],
      execute: (app, input) => app.editor.finish(input),
    }),
    define({
      id: "draft.create",
      description: "Save a complete writing draft without changing the manuscript.",
      permission: standardPermission.write,
      input: z.strictObject({
        intent: z.enum(["new", "edit", "rewrite", "reflection"]),
        body: z.string(),
        title: z.string().optional(),
        namespace: z.string().min(1).optional(),
        basis: z.string().min(1).optional(),
      }),
      output: z.strictObject({
        draft: z.string(),
        intent: z.enum(["new", "edit", "rewrite", "reflection"]),
        namespace: z.string(),
        body: z.string(),
        title: z.string().optional(),
        basis: z.string().optional(),
        supersedes: z.string().optional(),
        adopted: z.string().optional(),
      }),
      http: [{ method: "POST", path: "/drafts", status: 201 }],
      execute: (app, input, ctx) => app.drafts.create(input, ctx.options),
    }),
    define({
      id: "draft.read",
      description: "Read a saved draft.",
      permission: standardPermission.read,
      input: z.strictObject({ target: z.string().min(1) }),
      output: z.strictObject({
        draft: z.string(),
        intent: z.enum(["new", "edit", "rewrite", "reflection"]),
        namespace: z.string(),
        body: z.string(),
        title: z.string().optional(),
        basis: z.string().optional(),
        supersedes: z.string().optional(),
        adopted: z.string().optional(),
      }),
      mcp: { readOnlyHint: true },
      http: [{ method: "POST", path: "/drafts/read" }],
      execute: (app, input, ctx) => app.drafts.read(input, ctx.options),
    }),
    define({
      id: "draft.revise",
      description: "Save a new complete copy of a draft.",
      permission: standardPermission.write,
      input: z.strictObject({
        target: z.string().min(1),
        body: z.string(),
        title: z.string().optional(),
      }),
      output: z.strictObject({
        draft: z.string(),
        intent: z.enum(["new", "edit", "rewrite", "reflection"]),
        namespace: z.string(),
        body: z.string(),
        title: z.string().optional(),
        basis: z.string().optional(),
        supersedes: z.string().optional(),
        adopted: z.string().optional(),
      }),
      http: [{ method: "POST", path: "/drafts/revise" }],
      execute: (app, input, ctx) => app.drafts.revise(input, ctx.options),
    }),
    define({
      id: "draft.adopt",
      description: "Adopt a draft into a manuscript when its basis still matches.",
      permission: standardPermission.write,
      input: z.strictObject({ target: z.string().min(1) }),
      output: writeResultSchema,
      http: [{ method: "POST", path: "/drafts/adopt" }],
      execute: (app, input, ctx) => app.drafts.adopt(input, ctx.options),
    }),
  ];
}

export function allNousOperations(): readonly AnyOperation<NousApi>[] {
  return [...standardOperations<NousApi>(), ...nousOperations()];
}

export function createNousOperations(): ReturnType<typeof createOperationDirectory<NousApi>> {
  return createOperationDirectory<NousApi>(allNousOperations());
}

export type NousApplication = ApplicationApi<import("./settings.ts").NousSettings> & NousApi;
