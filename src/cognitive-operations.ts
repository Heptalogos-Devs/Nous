import {
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import { z } from "zod";
import type { NousApi } from "./app.js";
import { feedbackRequests, feedbackViewSchema } from "./feedback/contracts.js";
import {
  retrievalDeliveryInput,
  retrievalDeliveryOperation,
  retrievalDeliveryResult,
} from "./steward/delivery.js";
import { stewardArrangeInput, stewardReadInput, stewardResultSchema } from "./steward/steward.js";
import {
  workRequests,
  workRevisionSchema,
  workUseSchema,
  workViewSchema,
} from "./work/contracts.js";

const define = defineOperation<NousApi>();
const { read, write } = standardPermission;
const viewTool = { readOnlyHint: true, idempotentHint: true } as const;

export const workOperation = {
  create: "work.create",
  read: "work.read",
  history: "work.history",
  revise: "work.revise",
  setActive: "work.setActive",
  recordUse: "work.recordUse",
  uses: "work.uses",
} as const;
export const feedbackOperation = {
  record: "feedback.record",
  read: "feedback.read",
  list: "feedback.list",
  resolve: "feedback.resolve",
} as const;
export const stewardOperation = {
  arrange: "steward.arrange",
  read: "steward.read",
} as const;

export const cognitiveOperations: readonly AnyOperation<NousApi>[] = [
  define({
    id: workOperation.create,
    description: "Start a durable work context.",
    permission: write,
    input: workRequests.create,
    output: workViewSchema,
    http: [{ method: "POST", path: "/work", status: 201 }],
    execute: (app, request, ctx) => app.work.create(request, ctx.options),
    present: (value) => `${value.revision.identifier}  ${value.state.title}`,
  }),
  define({
    id: workOperation.read,
    description: "Read a current or exact work context.",
    permission: read,
    input: workRequests.read,
    output: workViewSchema,
    mcp: viewTool,
    http: [{ method: "POST", path: "/work/read" }],
    execute: (app, request, ctx) => app.work.read(request, ctx.options),
    present: (value, app, ctx) => app.materials.text({ ref: value.artifact }, ctx.options),
  }),
  define({
    id: workOperation.history,
    description: "List all exact work revisions.",
    permission: read,
    input: workRequests.history,
    output: z.array(workRevisionSchema),
    mcp: viewTool,
    http: [{ method: "POST", path: "/work/history" }],
    execute: (app, request) => app.work.history(request),
    present: (values) => values.map((value) => value.identifier).join("\n"),
  }),
  define({
    id: workOperation.revise,
    description: "Revise a work context against its exact base.",
    permission: write,
    input: workRequests.revise,
    output: workViewSchema,
    http: [{ method: "POST", path: "/work/revise" }],
    execute: (app, request, ctx) => app.work.revise(request, ctx.options),
    present: (value) => `${value.revision.identifier}  ${value.state.title}`,
  }),
  define({
    id: workOperation.setActive,
    description: "Replace the exact active source selections of a work context.",
    permission: write,
    input: workRequests.setActive,
    output: workViewSchema,
    http: [{ method: "POST", path: "/work/active" }],
    execute: (app, request, ctx) => app.work.setActive(request, ctx.options),
    present: (value) => `${value.revision.identifier}  ${value.state.title}`,
  }),
  define({
    id: workOperation.recordUse,
    description: "Record selections actually used in a specific work revision.",
    permission: write,
    input: workRequests.recordUse,
    output: workUseSchema,
    http: [{ method: "POST", path: "/work/uses", status: 201 }],
    execute: (app, request, ctx) => app.work.recordUse(request, ctx.options),
    present: (value) => `${value.revision.identifier}  ${value.purpose}`,
  }),
  define({
    id: workOperation.uses,
    description: "Read actual use records for a work context.",
    permission: read,
    input: workRequests.uses,
    output: z.array(workUseSchema),
    mcp: viewTool,
    http: [{ method: "POST", path: "/work/uses/list" }],
    execute: (app, request) => app.work.uses(request),
    present: (values) =>
      values.map((value) => `${value.revision.identifier}  ${value.purpose}`).join("\n"),
  }),
  define({
    id: feedbackOperation.record,
    description: "Record feedback on an exact manuscript revision or delivered evidence.",
    permission: write,
    input: feedbackRequests.record,
    output: feedbackViewSchema,
    http: [{ method: "POST", path: "/feedback", status: 201 }],
    execute: (app, request, ctx) => app.feedback.record(request, ctx.options),
    present: (value) => value.ref,
  }),
  define({
    id: feedbackOperation.read,
    description: "Read one feedback record and its disposition.",
    permission: read,
    input: feedbackRequests.read,
    output: feedbackViewSchema,
    mcp: viewTool,
    http: [{ method: "POST", path: "/feedback/read" }],
    execute: (app, request) => app.feedback.read(request),
  }),
  define({
    id: feedbackOperation.list,
    description: "List feedback in a namespace.",
    permission: read,
    input: feedbackRequests.list,
    output: z.array(feedbackViewSchema),
    mcp: viewTool,
    http: [{ method: "POST", path: "/feedback/list" }],
    execute: (app, request) => app.feedback.list(request),
    present: (values) =>
      values.map((value) => [value.ref, value.comment ?? value.value].join("  ")).join("\n"),
  }),
  define({
    id: feedbackOperation.resolve,
    description: "Save the outcome of reviewing feedback.",
    permission: write,
    input: feedbackRequests.resolve,
    output: feedbackViewSchema,
    http: [{ method: "POST", path: "/feedback/resolve" }],
    execute: (app, request) => app.feedback.resolve(request),
    present: (value) => `${value.ref}  ${value.resolution?.action ?? ""}`,
  }),
  define({
    id: stewardOperation.arrange,
    description: "Arrange saved evidence or exact selections into a sourced reading brief.",
    permission: write,
    input: stewardArrangeInput,
    output: stewardResultSchema,
    http: [{ method: "POST", path: "/reading-briefs", status: 201 }],
    execute: (app, request, ctx) => app.steward.arrange(request, ctx.options),
    present: (value) => `${value.ref}\n\n${value.markdown}`,
  }),
  define({
    id: stewardOperation.read,
    description: "Read a saved reading brief and its exact sources.",
    permission: read,
    input: stewardReadInput,
    output: stewardResultSchema,
    mcp: viewTool,
    http: [{ method: "POST", path: "/reading-briefs/read" }],
    execute: (app, request, ctx) => app.steward.read(request, ctx.options),
    present: (value) => value.markdown,
  }),
  define({
    id: retrievalDeliveryOperation,
    description: "Retrieve exact evidence and arrange it as one sourced reading delivery.",
    permission: write,
    input: retrievalDeliveryInput,
    output: retrievalDeliveryResult,
    http: [{ method: "POST", path: "/retrieve" }],
    execute: (app, request, ctx) => app.retrieve(request, ctx.options),
    present: (value) =>
      value.status === "complete"
        ? value.evidence.ref + "\n" + value.reading.ref + "\n\n" + value.reading.markdown
        : value.evidence.ref + "\n\n" + value.issue.code + " " + value.issue.message,
  }),
];
