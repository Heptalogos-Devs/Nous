import { defineOperation, standardPermission } from "@themelios/runtime/operations";
import { z } from "zod";
import type { NousApi } from "../../app.js";
import {
  collectionBuildInput,
  collectionCleanupInput,
  collectionCleanupResult,
  collectionInspectInput,
  collectionInspectResult,
  collectionLookupInput,
  collectionQueryInput,
  collectionQueryResult,
  collectionReadInput,
  collectionReadResult,
  collectionSegmentInput,
  collectionSegmentResult,
  collectionStatusResult,
  collectionSummary,
} from "./contracts.js";

const define = defineOperation<NousApi>();
const readTool = { readOnlyHint: true, idempotentHint: true } as const;
const display = (hit: { text: string; supportContext?: { text: string }[] | undefined }) =>
  [...(hit.supportContext ?? []).map(({ text }) => text), hit.text].join("\n");
export const collectionOperation = {
  build: "wave.collection.build",
  query: "wave.collection.query",
  read: "wave.collection.read",
  inspect: "wave.collection.inspect",
  segment: "wave.collection.segment",
  cleanup: "wave.collection.cleanup",
  status: "wave.collection.status",
  current: "wave.collection.current",
} as const;

export const collectionOperations = [
  define({
    id: collectionOperation.build,
    description: "Build an independent Wave collection from a manifest.",
    permission: standardPermission.write,
    input: collectionBuildInput,
    output: collectionSummary,
    mcp: { expose: false },
    execute: (app, request, ctx) => app.collections.build(request, ctx.options),
  }),
  define({
    id: collectionOperation.query,
    description: "Retrieve and rank exact candidates from a Wave collection.",
    permission: standardPermission.read,
    input: collectionQueryInput,
    output: collectionQueryResult,
    mcp: readTool,
    http: [{ method: "POST", path: "/wave/collections/query" }],
    execute: (app, request, ctx) => app.collections.query(request, ctx.options),
    present: ({ hits, groups }, app, ctx) => {
      if (!hits.length) return app.localize("nous.no_results", {}, ctx.locale);
      if (groups.length)
        return groups
          .map((group) =>
            [
              group.title ?? group.key,
              ...group.passages.map(
                (hit) => hit.candidate + " " + hit.lane + "=" + hit.score + "\n" + display(hit),
              ),
            ].join("\n"),
          )
          .join("\n\n");
      return hits
        .map(
          (hit, position) =>
            position +
            1 +
            ". " +
            (hit.title ?? hit.candidate) +
            " " +
            hit.lane +
            "=" +
            hit.score +
            "\n" +
            display(hit),
        )
        .join("\n\n");
    },
  }),
  define({
    id: collectionOperation.read,
    description: "Read exact candidate material and optional independent sources.",
    permission: standardPermission.read,
    input: collectionReadInput,
    output: collectionReadResult,
    mcp: readTool,
    http: [{ method: "POST", path: "/wave/collections/read" }],
    execute: (app, request, ctx) => app.collections.read(request, ctx.options),
    present: ({ text, sources }) =>
      !sources ? text : text + "\n\n" + JSON.stringify(sources, null, 2),
  }),
  define({
    id: collectionOperation.inspect,
    description: "Inspect one snapshot and its concept and source neighborhood.",
    permission: standardPermission.read,
    input: collectionInspectInput,
    output: collectionInspectResult,
    mcp: readTool,
    http: [{ method: "POST", path: "/wave/collections/inspect" }],
    execute: (app, request, ctx) => app.collections.inspect(request, ctx.options),
  }),
  define({
    id: collectionOperation.segment,
    description: "Segment ordered context using the collection embedding profile.",
    permission: standardPermission.read,
    input: collectionSegmentInput,
    output: collectionSegmentResult,
    mcp: readTool,
    http: [{ method: "POST", path: "/wave/collections/segment" }],
    execute: (app, request, ctx) => app.collections.segment(request, ctx.options),
  }),
  define({
    id: collectionOperation.cleanup,
    description: "Release old Wave snapshots while retaining current and requested snapshots.",
    permission: standardPermission.write,
    input: collectionCleanupInput,
    output: collectionCleanupResult,
    mcp: { expose: false },
    execute: (app, request, ctx) => app.collections.cleanup(request, ctx.options),
  }),
  define({
    id: collectionOperation.status,
    description: "List available Wave snapshots and their active selection.",
    permission: standardPermission.read,
    input: z.strictObject({}),
    output: collectionStatusResult,
    mcp: readTool,
    http: [{ method: "GET", path: "/wave/collections" }],
    execute: (app, request, ctx) => app.collections.status(request, ctx.options),
  }),
  define({
    id: collectionOperation.current,
    description: "Resolve the current snapshot of a collection or inspect a snapshot identity.",
    permission: standardPermission.read,
    input: collectionLookupInput,
    output: collectionSummary,
    mcp: readTool,
    execute: (app, request, ctx) => app.collections.current(request, ctx.options),
  }),
];
