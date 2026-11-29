import {
  defineOperation,
  standardPermission,
  type OperationContext,
} from "@themelios/runtime/operations";
import { nousWaveQueryInput } from "./wave-input.js";
import type { NousApi } from "./app.js";
import {
  waveEvidence,
  waveEvidenceRefInput,
  waveFollowInput,
  waveFollowResult,
  waveQueryResult,
  waveRefreshInput,
  waveRefreshResult,
  type WaveQueryResult,
} from "./wave/index.js";

const define = defineOperation<NousApi>();
const viewTool = { readOnlyHint: true, idempotentHint: true } as const;
export const waveOperation = {
  query: "wave.query",
  refresh: "wave.refresh",
  save: "wave.saveEvidence",
  read: "wave.readEvidence",
  follow: "wave.followEvidence",
} as const;

function presentHits({ hits }: WaveQueryResult, app: NousApi, ctx: OperationContext) {
  if (hits.length === 0) return app.localize("nous.no_results", {}, ctx.locale);
  return hits
    .map(({ title, revision, passage }, index) =>
      [
        `${index + 1}. ${title ?? app.localize("nous.untitled", {}, ctx.locale)}  ${revision.identifier}`,
        passage?.text,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}

export const waveOperations = [
  define({
    id: waveOperation.refresh,
    description: "Refresh the exact current retrieval index.",
    permission: standardPermission.write,
    input: waveRefreshInput,
    output: waveRefreshResult,
    http: [{ method: "POST", path: "/query/refresh" }],
    execute: (app, request, ctx) => app.wave.refresh(request, ctx.options),
  }),
  define({
    id: waveOperation.query,
    description: "Query one current collection using lexical, semantic or hybrid retrieval.",
    permission: standardPermission.read,
    input: nousWaveQueryInput,
    output: waveQueryResult,
    mcp: viewTool,
    http: [{ method: "POST", path: "/query" }],
    execute: (app, request, ctx) => app.wave.query(request, ctx.options),
    present: presentHits,
  }),
  define({
    id: waveOperation.save,
    description: "Query and save exact evidence.",
    permission: standardPermission.write,
    input: nousWaveQueryInput,
    output: waveEvidence,
    http: [{ method: "POST", path: "/evidence", status: 201 }],
    execute: (app, request, ctx) => app.wave.saveEvidence(request, ctx.options),
    present: (value, app, ctx) => [value.ref, presentHits(value.view, app, ctx)].join("\n\n"),
  }),
  define({
    id: waveOperation.read,
    description: "Read saved evidence and the exact query result it delivered.",
    permission: standardPermission.read,
    input: waveEvidenceRefInput,
    output: waveEvidence,
    mcp: viewTool,
    http: [{ method: "POST", path: "/evidence/read" }],
    execute: (app, request, ctx) => app.wave.readEvidence(request, ctx.options),
    present: (value, app, ctx) => presentHits(value.view, app, ctx),
  }),
  define({
    id: waveOperation.follow,
    description: "Read the exact passage at a saved evidence rank.",
    permission: standardPermission.read,
    input: waveFollowInput,
    output: waveFollowResult,
    mcp: viewTool,
    http: [{ method: "POST", path: "/evidence/follow" }],
    execute: (app, request, ctx) => app.wave.followEvidence(request, ctx.options),
    present: (value) => `${value.revision.identifier}\n\n${value.passage.text}`,
  }),
];
