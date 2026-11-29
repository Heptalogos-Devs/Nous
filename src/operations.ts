import { observeOperation } from "./runtime/dispatch.js";
import { editorOperations } from "./editor/operations.js";
import { collectionBuildInput } from "./wave/collections/index.js";
import { collectionOperation, collectionOperations } from "./wave/collections/operations.js";
import { modelToolOperations } from "./model-tools/operations.js";
import { mediaToolOperations } from "./media-tools/operations.js";
import { runtimeOperations } from "./runtime/operations.js";
import { conceptOperations } from "./concept-operations.js";
import { cognitiveMaintenanceOperations } from "./cognitive-maintenance-operation.js";
import { cognitiveOperations } from "./cognitive-operations.js";
import { standardOperations } from "@themelios/application";
import {
  defineOperation,
  standardPermission,
  type AnyOperation,
  type OperationContext,
} from "@themelios/runtime/operations";
import { z } from "zod";
import { waveOperations } from "./wave-operations.js";
import { writingOperations } from "./writing-operations.js";
import { presentSaved } from "./presentation.js";
import type { NousApi } from "./app.js";
import { lexicalSearchInput, lexicalSearchResult } from "./lexical/search.js";
import {
  draftViewSchema,
  manuscriptRequests as input,
  namespaceSchema,
  recordOutcomeSchema,
  recordViewSchema,
  revisionDiffSchema,
  revisionSummarySchema,
  type DraftView,
  type RecordView,
} from "./manuscripts/index.js";

const operation = defineOperation<NousApi>();
const { read, write } = standardPermission;
const viewTool = { readOnlyHint: true, idempotentHint: true } as const;

export const nousOperation = Object.freeze({
  addNote: "note.add",
  createJournal: "journal.create",
  list: "manuscript.list",
  read: "manuscript.read",
  replace: "manuscript.replace",
  patch: "manuscript.patch",
  history: "manuscript.history",
  diff: "manuscript.diff",
  archive: "manuscript.archive",
  restore: "manuscript.restore",
  recall: "manuscript.recall",
  createDraft: "draft.create",
  readDraft: "draft.read",
  reviseDraft: "draft.revise",
  adoptDraft: "draft.adopt",
  listNamespaces: "namespace.list",
  createNamespace: "namespace.create",
  renameNamespace: "namespace.rename",
  selectNamespace: "namespace.select",
  resolveNamespace: "namespace.current",
  lexical: "search.lexical",
} as const);

function presentBody(value: RecordView | DraftView, app: NousApi, context: OperationContext) {
  const rendered = Object.entries(value.sourceViews).flatMap(([key, entries]) => {
    const binding = value.citations.find((citation) => citation.key === key);
    const label = [key, binding?.name, binding?.ownerRevision?.identifier]
      .filter(Boolean)
      .join(" · ");
    return [`### ${label}`, ...entries.map((entry) => entry.text ?? entry.selection.ref)];
  });
  if (!rendered.length) return value.body;
  return [value.body, "## " + app.localize("nous.sources", {}, context.locale), ...rendered].join(
    "\n\n",
  );
}

function presentDraftSaved(draft: DraftView, app: NousApi, context: OperationContext) {
  return app.localize("nous.saved", { ref: draft.ref.identifier }, context.locale);
}

export function nousOperations({
  local = false,
}: { local?: boolean } = {}): readonly AnyOperation<NousApi>[] {
  return [
    ...standardOperations<NousApi>(),
    ...(local ? editorOperations : []),
    ...collectionOperations.map((entry): AnyOperation<NousApi> =>
      !local && entry.id === collectionOperation.build
        ? {
            ...entry,
            input: collectionBuildInput.omit({ files: true }),
            http: [{ method: "POST", path: "/wave/collections" }],
          }
        : entry,
    ),
    ...modelToolOperations<NousApi>(),
    ...mediaToolOperations<NousApi>(),
    ...runtimeOperations,
    ...waveOperations,
    ...writingOperations,
    ...cognitiveOperations,
    ...cognitiveMaintenanceOperations<NousApi>(),
    ...conceptOperations<NousApi>(),
    operation({
      id: nousOperation.addNote,
      description: "Save a note.",
      permission: write,
      input: input.addNote,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/notes", status: 201 }],
      execute: (app, request, ctx) => app.manuscripts.addNote(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.createJournal,
      description: "Create a journal manuscript.",
      permission: write,
      input: input.createJournal,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/journals", status: 201 }],
      execute: (app, request, ctx) => app.manuscripts.createJournal(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.read,
      description: "Read a manuscript head or exact revision and optionally expand its citations.",
      permission: read,
      input: input.read,
      output: recordViewSchema,
      mcp: viewTool,
      http: [{ method: "POST", path: "/manuscripts/read" }],
      execute: (app, request, ctx) => app.manuscripts.read(request, ctx.options),
      present: presentBody,
    }),
    operation({
      id: nousOperation.list,
      description: "List current manuscripts.",
      permission: read,
      input: input.list,
      output: z.array(revisionSummarySchema),
      mcp: viewTool,
      http: [{ method: "POST", path: "/manuscripts/list" }],
      execute: (app, request, ctx) => app.manuscripts.list(request, ctx.options),
      present: (entries, app, ctx) =>
        entries
          .map(
            ({ revision, title }) =>
              `${revision.identifier}  ${title ?? app.localize("nous.untitled", {}, ctx.locale)}`,
          )
          .join("\n"),
    }),
    operation({
      id: nousOperation.replace,
      description: "Replace a manuscript against an exact revision.",
      permission: write,
      input: input.replace,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/manuscripts/replace" }],
      execute: (app, request, ctx) => app.manuscripts.replace(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.patch,
      description: "Apply exact text edits against one revision.",
      permission: write,
      input: input.apply,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/manuscripts/patch" }],
      execute: (app, request, ctx) => app.manuscripts.apply(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.history,
      description: "List immutable revisions for a manuscript.",
      permission: read,
      input: input.history,
      output: z.array(revisionSummarySchema),
      mcp: viewTool,
      http: [{ method: "POST", path: "/manuscripts/history" }],
      execute: (app, request, ctx) => app.manuscripts.history(request, ctx.options),
      present: (entries) =>
        entries
          .map(({ revision, title }) => [revision.identifier, title].filter(Boolean).join("  "))
          .join("\n"),
    }),
    operation({
      id: nousOperation.diff,
      description: "Compare two exact manuscript revisions.",
      permission: read,
      input: input.diff,
      output: revisionDiffSchema,
      mcp: viewTool,
      http: [{ method: "POST", path: "/manuscripts/diff" }],
      execute: (app, request, ctx) => app.manuscripts.diff(request, ctx.options),
      present: (value) => value.unified,
    }),
    operation({
      id: nousOperation.archive,
      description: "Archive a manuscript while retaining its history.",
      permission: write,
      input: input.archive,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/manuscripts/archive" }],
      execute: (app, request, ctx) => app.manuscripts.archive(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.restore,
      description: "Restore an archived manuscript to the current collection.",
      permission: write,
      input: input.restore,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/manuscripts/restore" }],
      execute: (app, request, ctx) => app.manuscripts.restore(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.recall,
      description: "Enable or disable recall for a note.",
      permission: write,
      input: input.setRecall,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/manuscripts/recall" }],
      execute: (app, request, ctx) => app.manuscripts.setRecall(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.createDraft,
      description: "Save a complete new manuscript or revision draft for review.",
      permission: write,
      input: input.createDraft,
      output: draftViewSchema,
      http: [{ method: "POST", path: "/drafts", status: 201 }],
      execute: (app, request, ctx) => app.manuscripts.createDraft(request, ctx.options),
      present: presentDraftSaved,
    }),
    operation({
      id: nousOperation.readDraft,
      description: "Read a draft and optionally expand its citations.",
      permission: read,
      input: input.readDraft,
      output: draftViewSchema,
      mcp: viewTool,
      http: [{ method: "POST", path: "/drafts/read" }],
      execute: (app, request, ctx) => app.manuscripts.readDraft(request, ctx.options),
      present: presentBody,
    }),
    operation({
      id: nousOperation.reviseDraft,
      description: "Create an edited draft from an earlier draft.",
      permission: write,
      input: input.reviseDraft,
      output: draftViewSchema,
      http: [{ method: "POST", path: "/drafts/revise" }],
      execute: (app, request, ctx) => app.manuscripts.reviseDraft(request, ctx.options),
      present: presentDraftSaved,
    }),
    operation({
      id: nousOperation.adoptDraft,
      description: "Adopt a draft and return the exact adopted revision.",
      permission: write,
      input: input.adoptDraft,
      output: recordOutcomeSchema,
      http: [{ method: "POST", path: "/drafts/adopt" }],
      execute: (app, request, ctx) => app.manuscripts.adoptDraft(request, ctx.options),
      present: presentSaved,
    }),
    operation({
      id: nousOperation.listNamespaces,
      description: "List the instance's namespaces.",
      permission: read,
      input: input.listNamespaces,
      output: z.array(namespaceSchema),
      mcp: viewTool,
      http: [{ method: "GET", path: "/namespaces" }],
      execute: (app, request) => app.manuscripts.listNamespaces(request),
      present: (values) => values.map(({ name }) => name).join("\n"),
    }),
    operation({
      id: nousOperation.createNamespace,
      description: "Create a namespace.",
      permission: write,
      input: input.createNamespace,
      output: namespaceSchema,
      http: [{ method: "POST", path: "/namespaces", status: 201 }],
      execute: (app, request) => app.manuscripts.createNamespace(request),
      present: (value) => value.name,
    }),
    operation({
      id: nousOperation.renameNamespace,
      description: "Rename a namespace without changing its identity.",
      permission: write,
      input: input.renameNamespace,
      output: namespaceSchema,
      http: [{ method: "POST", path: "/namespaces/rename" }],
      execute: (app, request) => app.manuscripts.renameNamespace(request),
      present: (value) => value.name,
    }),
    operation({
      id: nousOperation.resolveNamespace,
      description: "Resolve the selected or explicit namespace and its collection generation.",
      permission: read,
      input: input.resolveNamespace,
      output: namespaceSchema,
      mcp: viewTool,
      http: [{ method: "POST", path: "/namespaces/resolve" }],
      execute: (app, request) => app.manuscripts.resolveNamespace(request),
      present: ({ name }) => name,
    }),
    operation({
      id: nousOperation.selectNamespace,
      description: "Select the default namespace.",
      permission: standardPermission.admin,
      input: input.selectNamespace,
      output: namespaceSchema,
      mcp: { expose: false },
      http: [{ method: "POST", path: "/namespaces/select" }],
      execute: (app, request) => app.manuscripts.selectNamespace(request),
      present: (value) => value.name,
    }),
    operation({
      id: nousOperation.lexical,
      description: "Search the current collection for multilingual terms.",
      permission: read,
      input: lexicalSearchInput,
      output: lexicalSearchResult,
      mcp: viewTool,
      http: [{ method: "POST", path: "/query/lexical" }],
      execute: (app, request, ctx) => app.lexical.search(request, ctx.options),
      present: ({ hits }, app, ctx) =>
        hits.length === 0
          ? app.localize("nous.no_results", {}, ctx.locale)
          : hits
              .map(({ title, revision, passage }) =>
                [
                  `${title ?? app.localize("nous.untitled", {}, ctx.locale)}  ${revision.identifier}`,
                  passage?.text,
                ]
                  .filter(Boolean)
                  .join("\n"),
              )
              .join("\n\n"),
    }),
  ].map(observeOperation);
}
