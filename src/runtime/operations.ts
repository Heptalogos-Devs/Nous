import { jsonSchema } from "@themelios/core";
import { timeDomainSchema } from "@themelios/core/time";
import {
  defineOperation,
  standardPermission,
  runtimeOperationStateSchema,
  type AnyOperation,
} from "@themelios/runtime/operations";
import { z } from "zod";
import type { NousApi } from "../app.js";
import { parseTimeInput, parsedTimeSchema, timeDomainList } from "./time.js";

const define = defineOperation<NousApi>();
const { read, write, admin } = standardPermission;
const readTool = { readOnlyHint: true, idempotentHint: true } as const;
const empty = z.strictObject({});
export const runtimeOperation = {
  list: "runtime.listOperations",
  read: "runtime.readOperation",
  wait: "runtime.waitOperation",
  cancel: "runtime.cancelOperation",
} as const;
export const runtimeTools = {
  check: "runtime.check",
  logs: "runtime.logs",
  timeParse: "time.parse",
  timeNow: "time.now",
  timeDomains: "time.domains",
  configInspect: "configuration.inspect",
  configValidate: "configuration.validate",
  configSchema: "configuration.schema",
  configRemove: "configuration.removeResource",
} as const;
const logEvent = z.record(z.string(), jsonSchema);
const logResult = z.strictObject({
  traceId: z.string(),
  operation: z.string(),
  outcome: z.string(),
  terminal: logEvent.nullable(),
  attempts: z.array(logEvent),
  events: z.array(logEvent),
});

const checkResult = z.strictObject({
  instanceId: z.uuid(),
  name: z.string(),
  state: z.literal("open"),
  configuration: z.strictObject({ restartRequired: z.array(z.string()).readonly() }),
  storage: z.strictObject({ cut: z.string(), objects: z.string(), cache: z.string() }),
  timeDomains: z.array(timeDomainSchema),
  modelBindings: z.array(
    z.strictObject({
      name: z.string(),
      connection: z.string(),
      operations: z.array(z.string()).readonly(),
      space: z.string().optional(),
    }),
  ),
  tasks: z.array(z.string()),
  media: z.strictObject({ ffmpeg: z.string().nullable(), ffprobe: z.string().nullable() }),
  retrieval: z.strictObject({
    namespace: z.string(),
    generation: z.int().nonnegative(),
    searchable: z.int().nonnegative(),
    nexusInstalled: z.boolean(),
  }),
  execution: z.strictObject({ active: z.int().nonnegative(), roots: z.int().nonnegative() }),
  logging: z.strictObject({
    file: z.boolean(),
    directory: z.string(),
    level: z.string(),
    capturesModelContent: z.boolean(),
  }),
  recentProblems: z.array(logEvent),
});

export const runtimeOperations: readonly AnyOperation<NousApi>[] = [
  define({
    id: runtimeOperation.list,
    description: "List root operations held by this runtime session.",
    permission: write,
    input: empty,
    output: z.array(runtimeOperationStateSchema),
    http: [{ method: "GET", path: "/runtime/operations" }],
    mcp: readTool,
    execute: (app) => app.execution.operations.list(),
    present: (entries) =>
      entries
        .map(({ operationId, operation, outcome }) => [operationId, operation, outcome].join("  "))
        .join("\n"),
  }),
  ...(["read", "wait", "cancel"] as const).map((action) =>
    define({
      id: runtimeOperation[action],
      description:
        action === "wait"
          ? "Wait for one operation without cancelling it."
          : action === "cancel"
            ? "Cancel actual work and wait for its cleanup."
            : "Read one root operation's state.",
      permission: write,
      input: z.strictObject({ operationId: z.uuid() }),
      output: runtimeOperationStateSchema,
      http: [{ method: "POST", path: "/runtime/operations/" + action }],
      execute: (app, { operationId }, ctx) =>
        action === "read"
          ? app.execution.operations.read(operationId)
          : app.execution.operations[action](operationId, ctx.options),
    }),
  ),
  define({
    id: runtimeTools.check,
    description:
      "Inspect effective settings, storage, models, media, retrieval and execution without model calls.",
    permission: read,
    input: z.strictObject({ details: z.boolean().optional() }),
    output: checkResult,
    http: [{ method: "GET", path: "/runtime/check" }],
    mcp: readTool,
    execute: (app, request, ctx) => app.runtime.check(request, ctx.options),
    present: (value) =>
      [
        `${value.name}  ${value.state}`,
        `Storage  cut ${value.storage.cut}`,
        `Retrieval  ${value.retrieval.searchable} manuscripts in ${value.retrieval.namespace}`,
        `Models  ${value.modelBindings.map(({ name }) => name).join(", ") || "—"}`,
        `Execution  ${value.execution.roots} active`,
        ...value.recentProblems.map((item) =>
          [item.operation, item.outcome, item.traceId].filter(Boolean).join("  "),
        ),
      ].join("\n"),
  }),
  define({
    id: runtimeTools.logs,
    description: "Read retained diagnostic events for an operation or unambiguous trace prefix.",
    permission: admin,
    input: z.strictObject({ operation: z.string().trim().min(1) }),
    output: logResult,
    http: [{ method: "POST", path: "/runtime/logs" }],
    mcp: { expose: false },
    execute: (app, request, ctx) => app.runtime.logs(request, ctx.options),
    present: ({ operation, outcome, traceId, events }) =>
      [
        `${operation}  ${outcome}  ${traceId}`,
        ...events.map(({ time, event, stage, code }) =>
          [time, event, stage, code].filter(Boolean).join("  "),
        ),
      ].join("\n"),
  }),
  define({
    id: runtimeTools.timeParse,
    description:
      "Parse a date, clock time, uncertain expression or coordinate in a registered domain.",
    permission: read,
    input: parseTimeInput,
    output: parsedTimeSchema,
    mcp: readTool,
    http: [{ method: "POST", path: "/time/parse" }],
    execute: (app, request) => app.time.parse(request),
  }),
  define({
    id: runtimeTools.timeNow,
    description: "Read the runtime clock and its exact UTC coordinate.",
    permission: read,
    input: empty,
    output: parsedTimeSchema,
    mcp: readTool,
    http: [{ method: "GET", path: "/time/now" }],
    execute: (app) => app.time.parse({ value: app.clockNow() }),
  }),
  define({
    id: runtimeTools.timeDomains,
    description: "List registered coordinate domains.",
    permission: read,
    input: empty,
    output: timeDomainList,
    mcp: readTool,
    http: [{ method: "GET", path: "/time/domains" }],
    execute: (app) => app.time.domains(),
    present: (entries) => entries.map(({ id, label }) => `${id}  ${label}`).join("\n"),
  }),
  define({
    id: runtimeTools.configInspect,
    description: "Read active, prospective or saved configuration values.",
    permission: admin,
    input: z.strictObject({ view: z.enum(["active", "prospective", "saved"]).default("active") }),
    output: jsonSchema,
    mcp: { expose: false },
    http: [{ method: "POST", path: "/configuration/inspect" }],
    execute: (app, { view }) => app.configuration.inspect(view),
  }),
  define({
    id: runtimeTools.configSchema,
    description: "Read the configured application setting schema.",
    permission: read,
    input: empty,
    output: jsonSchema,
    mcp: readTool,
    http: [{ method: "GET", path: "/configuration/schema" }],
    execute: (app) => app.configuration.schema(),
  }),
  define({
    id: runtimeTools.configValidate,
    description: "Validate persisted configuration and resource references without activation.",
    permission: admin,
    input: empty,
    output: z.strictObject({ valid: z.literal(true) }),
    http: [{ method: "POST", path: "/configuration/validate" }],
    mcp: { expose: false },
    execute: (app) => app.configuration.validate(),
  }),
  define({
    id: runtimeTools.configRemove,
    description: "Remove a managed configuration resource after validating its references.",
    permission: admin,
    input: z.strictObject({ path: z.string().min(1) }),
    output: jsonSchema,
    http: [{ method: "POST", path: "/configuration/remove-resource" }],
    mcp: { expose: false },
    execute: (app, { path }) => app.configuration.removeResource(path),
  }),
];
