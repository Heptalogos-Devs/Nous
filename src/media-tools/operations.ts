import { savedResultSchema } from "@themelios/core";
import {
  defineOperation,
  standardPermission,
  type AnyOperation,
} from "@themelios/runtime/operations";
import {
  mediaAnalyzeOutcomeSchema,
  mediaInspectOutcomeSchema,
  mediaToolRequests,
} from "./contracts.js";
import type { MediaTools } from "./index.js";

export const mediaToolOperation = {
  inspect: "media.inspect",
  analyze: "media.analyze",
  transcribe: "media.transcribe",
} as const;

export function mediaToolOperations<
  App extends { mediaTools: MediaTools },
>(): readonly AnyOperation<App>[] {
  const op = defineOperation<App>();
  const { read, write } = standardPermission;
  return [
    op({
      id: mediaToolOperation.inspect,
      description: "Inspect the original format and validate the selected media range.",
      permission: read,
      input: mediaToolRequests.inspect,
      output: mediaInspectOutcomeSchema,
      http: [{ method: "POST", path: "/media/inspect" }],
      mcp: { readOnlyHint: true, idempotentHint: true },
      execute: ({ mediaTools }, input, context) => mediaTools.inspect(input, context.options),
    }),
    op({
      id: mediaToolOperation.analyze,
      description: "Describe or extract structure from exact media selections.",
      permission: write,
      input: mediaToolRequests.analyze,
      output: mediaAnalyzeOutcomeSchema,
      http: [{ method: "POST", path: "/media/analyze" }],
      execute: ({ mediaTools }, input, context) => mediaTools.analyze(input, context.options),
      present: ({ descriptions, results }) =>
        [...descriptions, ...results]
          .map(
            ({ value, ref }) =>
              `${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n\n${ref}`,
          )
          .join("\n\n"),
    }),
    op({
      id: mediaToolOperation.transcribe,
      description:
        "Transcribe selected audio or a video audio track and save the text and available timestamps.",
      permission: write,
      input: mediaToolRequests.transcribe,
      output: savedResultSchema,
      http: [{ method: "POST", path: "/media/transcribe" }],
      execute: ({ mediaTools }, input, context) => mediaTools.transcribe(input, context.options),
      present: ({ ref, value }) =>
        `${value && typeof value === "object" && !Array.isArray(value) ? value.text : ""}\n\n${ref}`,
    }),
  ];
}
