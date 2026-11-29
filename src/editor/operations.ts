import {
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import { z } from "zod";
import type { NousApi } from "../app.js";
import {
  namespaceSelectorSchema,
  recordOutcomeSchema,
  recordTargetSchema,
  revisionRefSchema,
} from "../manuscripts/index.js";
import { presentSaved } from "../presentation.js";

const define = defineOperation<NousApi>();
const location = z.strictObject({ session: z.string().min(1), file: z.string().min(1) });
const kind = z.enum(["note", "journal"]);
const recovery = z.strictObject({ session: z.string().min(1), kind: kind.optional() });
export const editorOperation = {
  begin: "editor.begin",
  save: "editor.save",
  acknowledge: "editor.acknowledge",
} as const;

export const editorOperations: readonly AnyOperation<NousApi>[] = [
  define({
    id: editorOperation.begin,
    permission: standardPermission.write,
    description: "Open a recoverable local working copy pinned to a manuscript revision.",
    input: z.strictObject({
      kind,
      target: recordTargetSchema,
      namespace: namespaceSelectorSchema.optional(),
    }),
    output: location,
    mcp: { expose: false },
    http: [],
    execute: (app, input, ctx) => app.editor.begin(input, ctx.options),
  }),
  define({
    id: editorOperation.save,
    permission: standardPermission.write,
    description: "Save the working copy against the originally selected revision.",
    input: recovery,
    output: recordOutcomeSchema,
    present: presentSaved,
    mcp: { expose: false },
    http: [],
    execute: (app, input, ctx) => app.editor.save(input, ctx.options),
  }),
  define({
    id: editorOperation.acknowledge,
    permission: standardPermission.write,
    description: "Clear a working copy once the exact committed revision was delivered.",
    input: recovery.extend({ revision: revisionRefSchema }),
    output: z.strictObject({ cleared: z.literal(true) }),
    mcp: { expose: false },
    http: [],
    execute: async (app, input, ctx) => {
      await app.editor.acknowledge(input, ctx.options);
      return { cleared: true as const };
    },
  }),
];
