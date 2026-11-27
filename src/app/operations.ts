import { standardOperations, type ApplicationApi } from "@themelios/application";
import {
  createOperationDirectory,
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import { z } from "zod";
import {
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
  ];
}

export function allNousOperations(): readonly AnyOperation<NousApi>[] {
  return [...standardOperations<NousApi>(), ...nousOperations()];
}

export function createNousOperations(): ReturnType<typeof createOperationDirectory<NousApi>> {
  return createOperationDirectory<NousApi>(allNousOperations());
}

export type NousApplication = ApplicationApi<import("./settings.ts").NousSettings> & NousApi;
