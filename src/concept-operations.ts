import {
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import { z } from "zod";
import {
  annotationCommitSchema,
  annotationProposalViewSchema,
  annotationRequests,
  annotationViewSchema,
  conceptRequests,
  conceptRevisionViewSchema,
  type ConceptRevisionView,
  type ConceptServices,
} from "./concepts/index.js";

export const conceptOperation = {
  create: "concepts.create",
  read: "concepts.read",
  list: "concepts.list",
  find: "concepts.find",
  revise: "concepts.revise",
  proposeAnnotation: "annotations.propose",
  adoptAnnotation: "annotations.adopt",
  readAnnotation: "annotations.read",
  readProposal: "annotations.readProposal",
} as const;

function showConcept({ ref, label, description, aliases }: ConceptRevisionView): string {
  return [`${ref.identifier} · ${label}`, description, aliases.join(" · ")]
    .filter(Boolean)
    .join("\n");
}

export function conceptOperations<App extends ConceptServices>(): readonly AnyOperation<App>[] {
  const define = defineOperation<App>();
  const { read, write } = standardPermission;
  const view = { readOnlyHint: true, idempotentHint: true } as const;
  return [
    define({
      id: conceptOperation.create,
      description: "Create a concept with its first meaning.",
      permission: write,
      input: conceptRequests.create,
      output: conceptRevisionViewSchema,
      http: [{ method: "POST", path: "/concepts", status: 201 }],
      execute: (app, request) => app.concepts.create(request),
      present: showConcept,
    }),
    define({
      id: conceptOperation.read,
      description: "Read an exact concept meaning or the current revision.",
      permission: read,
      input: conceptRequests.read,
      output: conceptRevisionViewSchema,
      mcp: view,
      http: [{ method: "POST", path: "/concepts/read" }],
      execute: (app, request) => app.concepts.read(request),
      present: showConcept,
    }),
    define({
      id: conceptOperation.list,
      description: "List concept meanings in the selected namespace.",
      permission: read,
      input: conceptRequests.list,
      output: z.array(conceptRevisionViewSchema),
      mcp: view,
      http: [{ method: "POST", path: "/concepts/list" }],
      execute: (app, request) => app.concepts.list(request),
      present: (items) => items.map(showConcept).join("\n\n"),
    }),
    define({
      id: conceptOperation.find,
      description: "Find current concepts by name or alias.",
      permission: read,
      input: conceptRequests.find,
      output: z.array(conceptRevisionViewSchema),
      mcp: view,
      http: [{ method: "POST", path: "/concepts/find" }],
      execute: (app, request) => app.concepts.find(request),
      present: (items) => items.map(showConcept).join("\n\n"),
    }),
    define({
      id: conceptOperation.revise,
      description: "Save a new meaning against the selected concept revision.",
      permission: write,
      input: conceptRequests.revise,
      output: conceptRevisionViewSchema,
      http: [{ method: "POST", path: "/concepts/revise" }],
      execute: (app, request) => app.concepts.revise(request),
      present: showConcept,
    }),
    define({
      id: conceptOperation.proposeAnnotation,
      description: "Save a manual or model-generated concept annotation proposal.",
      permission: write,
      input: annotationRequests.propose,
      output: annotationProposalViewSchema,
      http: [{ method: "POST", path: "/annotations/propose", status: 201 }],
      execute: (app, request, ctx) => app.annotations.propose(request, ctx.options),
      present: ({ resultRef }) => resultRef,
    }),
    define({
      id: conceptOperation.adoptAnnotation,
      description: "Adopt a saved annotation on its exact manuscript revision.",
      permission: write,
      input: annotationRequests.adopt,
      output: annotationCommitSchema,
      http: [{ method: "POST", path: "/annotations/adopt" }],
      execute: (app, request, ctx) => app.annotations.adopt(request, ctx.options),
      present: ({ annotation }) => annotation.ref.identifier,
    }),
    define({
      id: conceptOperation.readAnnotation,
      description: "Read a saved annotation and its exact concept bindings and paths.",
      permission: read,
      input: annotationRequests.read,
      output: annotationViewSchema,
      mcp: view,
      http: [{ method: "POST", path: "/annotations/read" }],
      execute: (app, request) => app.annotations.read(request),
      present: (value) =>
        [
          value.ref.identifier,
          value.revision.identifier,
          ...Object.values(value.bindings).map(showConcept),
        ].join("\n\n"),
    }),
    define({
      id: conceptOperation.readProposal,
      description: "Read an annotation proposal with the manuscript blocks it used.",
      permission: read,
      input: annotationRequests.readProposal,
      output: annotationProposalViewSchema,
      mcp: view,
      http: [{ method: "POST", path: "/annotations/read-proposal" }],
      execute: (app, request, ctx) => app.annotations.readProposal(request, ctx.options),
    }),
  ];
}
