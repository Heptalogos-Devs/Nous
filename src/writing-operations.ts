import {
  defineOperation,
  standardPermission,
  type OperationContext,
} from "@themelios/runtime/operations";
import type { NousApi } from "./app.js";
import { presentSaved } from "./presentation.js";
import {
  draftFromResultRequestSchema,
  generateWritingRequestSchema,
  writingOutcomeSchema,
  type WritingOutcome,
} from "./writing/index.js";

const define = defineOperation<NousApi>();
export const writingOperation = {
  generate: "writing.generate",
  stream: "writing.stream",
  fromResult: "writing.draftFromResult",
} as const;

function presentWriting(value: WritingOutcome, app: NousApi, ctx: OperationContext) {
  if (value.status === "no_material")
    return app.localize("nous.writing_no_material", { result: value.result }, ctx.locale);
  const identity =
    value.status === "adopted" ? presentSaved(value.record, app, ctx) : value.draft.ref.identifier;
  return [identity, "", value.draft.body].join("\n");
}

export const writingOperations = [
  define({
    id: writingOperation.generate,
    description: "Generate a new journal, exact edit, rewrite or reflection.",
    permission: standardPermission.write,
    input: generateWritingRequestSchema,
    output: writingOutcomeSchema,
    http: [{ method: "POST", path: "/writing/generate" }],
    execute: (app, request, ctx) => app.writing.generate(request, ctx.options),
    present: presentWriting,
  }),
  define({
    id: writingOperation.stream,
    description: "Stream a writing task and save its final result and draft.",
    permission: standardPermission.write,
    kind: "stream",
    input: generateWritingRequestSchema,
    output: writingOutcomeSchema,
    http: [{ method: "POST", path: "/writing/stream" }],
    mcp: { expose: false },
    execute: (app, request, ctx) => app.writing.stream(request, ctx.options),
    present: (value, app, ctx) =>
      value.status === "adopted"
        ? presentSaved(value.record, app, ctx)
        : value.status === "draft"
          ? value.draft.ref.identifier
          : app.localize("nous.writing_no_material", { result: value.result }, ctx.locale),
  }),
  define({
    id: writingOperation.fromResult,
    description: "Form a draft from a previously saved writing result.",
    permission: standardPermission.write,
    input: draftFromResultRequestSchema,
    output: writingOutcomeSchema,
    http: [{ method: "POST", path: "/writing/from-result" }],
    execute: (app, request, ctx) => app.writing.draftFromResult(request, ctx.options),
    present: presentWriting,
  }),
];
