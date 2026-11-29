import { defineTask } from "@themelios/models";
import { sourceKeySchema } from "@themelios/core";
import { z } from "zod";

export const stewardTaskId = "arrange-reading";
export const maxStewardSources = 12;
export const readingBriefSchema = z.strictObject({
  title: z.string().min(1),
  items: z
    .array(
      z.strictObject({
        kind: z.enum(["finding", "condition", "disagreement", "background", "question"]),
        markdown: z.string().min(1),
        sourceKeys: z.array(sourceKeySchema),
      }),
    )
    .min(1)
    .max(12),
});

export const stewardTask = defineTask({
  id: stewardTaskId,
  title: "Arrange attributed evidence",
  purpose: "Prepare a reading brief with original evidence for each finding.",
  input: z.strictObject({
    query: z.string().nullable(),
    purpose: z.string(),
    language: z.string().nullable(),
  }),
  output: { kind: "json", schema: readingBriefSchema },
  requirements: {
    minMaterials: 1,
    maxMaterials: maxStewardSources,
    inputs: [
      { mediaType: "text/plain", accepts: [["text"]] },
      { mediaType: "text/markdown", accepts: [["text"]] },
    ],
  },
  templates: { system: "system.md.liquid", user: "user.md.liquid" },
  validateOutput: (brief, sources) =>
    brief.items.flatMap((item, index) => {
      if (
        item.sourceKeys.every((key) => sources.has(key)) &&
        (item.kind === "question" || item.sourceKeys.length > 0)
      )
        return [];
      return [
        {
          path: ["items", index, "sourceKeys"],
          code: "invalid_citation",
          messageKey: "steward.invalid_citation",
        },
      ];
    }),
});
