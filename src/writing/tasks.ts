import {
  defineTask,
  textOutput,
  type TaskDefinition,
  type TaskRequirements,
} from "@themelios/models";
import type { Json } from "@themelios/core";
import { z } from "zod";
import { languageMaterialInputs } from "../model-materials.js";
import { editProposalSchema, type WritingContext } from "./contracts.js";

const catalogEntry = z.strictObject({
  key: z.string().nullable(),
  name: z.string().nullable(),
  kind: z.enum(["source", "target", "base"]),
});
const writingVariables = z.strictObject({
  topic: z.string().nullable().default(null),
  instruction: z.string().nullable().default(null),
  author: z.string().nullable().default(null),
  viewpoint: z.string().nullable().default(null),
  purpose: z.string().nullable().default(null),
  inherited: z.array(z.strictObject({ key: z.string(), name: z.string().nullable() })).default([]),
  feedback: z
    .array(
      z.strictObject({
        category: z.string(),
        value: z.string(),
        comment: z.string().nullable(),
        mapping: z.string().nullable(),
      }),
    )
    .default([]),
  catalog: z.array(catalogEntry).default([]),
});
export type WritingVariables = z.output<typeof writingVariables>;

const requirements: TaskRequirements = {
  minMaterials: 1,
  inputs: [
    ...languageMaterialInputs,
    { mediaType: "video/*", accepts: [["visual", "speech", "motion"], ["text"]] },
  ],
};

export const writingTaskIds = {
  new: "journal-draft",
  edit: "journal-edit",
  rewrite: "journal-rewrite",
  reflection: "journal-reflect",
} as const satisfies Record<WritingContext["intent"], string>;

function writingTask<O extends Json>(
  intent: WritingContext["intent"],
  title: string,
  purpose: string,
  output: TaskDefinition<WritingVariables, O>["output"],
) {
  return defineTask({
    id: writingTaskIds[intent],
    title,
    purpose,
    input: writingVariables,
    output,
    requirements,
    templates: { system: "system.md.liquid", user: "user.md.liquid" },
  });
}

export const writingTasks: readonly TaskDefinition<Json, Json, unknown>[] = [
  writingTask(
    "new",
    "Write a Journal",
    "Write a complete manuscript from selected sources.",
    textOutput,
  ),
  writingTask(
    "edit",
    "Propose local edits",
    "Propose exact edits within the selected parts of a manuscript.",
    { kind: "json", schema: editProposalSchema },
  ),
  writingTask(
    "rewrite",
    "Rewrite a Journal",
    "Rewrite the entire manuscript in accordance with the requested direction.",
    textOutput,
  ),
  writingTask(
    "reflection",
    "Reflect across Journals",
    "Write a new reflection using the selected exact manuscripts.",
    textOutput,
  ),
];
