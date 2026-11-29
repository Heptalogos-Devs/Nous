import {
  defineTask,
  textOutput,
  type ModelOutput,
  type SourceDirectory,
  type TaskDefinition,
  type TaskRequirements,
} from "@themelios/models";
import type { Json } from "@themelios/core";
import { z } from "zod";
import { languageMaterialInputs } from "../model-materials.js";

const taskInput = z.strictObject({
  question: z.string().default(""),
  instructions: z.string().default(""),
});
type Variables = z.output<typeof taskInput>;
const languageRequirements: TaskRequirements = {
  minMaterials: 1,
  inputs: [
    ...languageMaterialInputs,
    {
      mediaType: "video/*",
      accepts: [
        ["visual", "speech", "motion"],
        ["visual", "motion"],
        ["speech"],
        ["visual"],
        ["text"],
      ],
    },
  ],
};

const materialKey = z.string().min(1);
const information = z.strictObject({
  title: z.string(),
  items: z.array(z.strictObject({ text: z.string(), sourceKeys: z.array(materialKey) })),
});
const passages = z.strictObject({ keys: z.array(materialKey) });
const emptyCustom = z.strictObject({ answer: z.string() });

function checkSourceKeys(keys: readonly string[], directory: SourceDirectory) {
  const known = new Set(directory.entries.map(({ key }) => key));
  return [...new Set(keys)]
    .filter((key) => !known.has(key))
    .map((key) => ({
      code: "model.source_unknown",
      messageKey: "model.source_unknown",
      path: ["sources", key],
      params: { key },
    }));
}

function task<O extends Json>(
  id: string,
  title: string,
  purpose: string,
  output: ModelOutput<O>,
  validateOutput?: TaskDefinition<Variables, O>["validateOutput"],
) {
  return defineTask({
    id,
    title,
    purpose,
    output,
    input: taskInput,
    requirements: languageRequirements,
    templates: { system: "system.md.liquid", user: "user.md.liquid" },
    ...(validateOutput && { validateOutput }),
  });
}

export const toolTasks: readonly TaskDefinition<Json, Json, unknown>[] = [
  task(
    "summarize",
    "Summarize materials",
    "Summarize the central evidence and qualifications across the selected materials.",
    textOutput,
  ),
  task(
    "describe-media",
    "Describe media",
    "Describe what is present in the actual delivered views, text or audio.",
    textOutput,
  ),
  task(
    "extract-information",
    "Extract information",
    "Extract factual observations and identify their sources.",
    { kind: "json", schema: information },
    (value, directory) =>
      checkSourceKeys(
        value.items.flatMap(({ sourceKeys }) => sourceKeys),
        directory,
      ),
  ),
  task(
    "custom-reading",
    "Read with an output schema",
    "Answer a question and return the requested structure.",
    { kind: "json", schema: emptyCustom },
  ),
  task(
    "select-passages",
    "Select passages",
    "Identify relevant passages from the supplied candidates.",
    { kind: "json", schema: passages },
    (value, directory) => checkSourceKeys(value.keys, directory),
  ),
];
