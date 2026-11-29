import type { ApplicationTasks } from "@themelios/application";
import type { Materials, Results } from "@themelios/content";
import {
  appError,
  artifactRefSchema,
  parseJson,
  parseValue,
  resultValueSelection,
  selectionRangeKey,
  selectionSchema,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import { z } from "zod";
import type { Wave } from "../wave/index.js";
import { maxStewardSources, readingBriefSchema, stewardTaskId } from "./task.js";

const nonempty = z.string().trim().min(1);
const readingInput = {
  purpose: nonempty,
  language: nonempty.optional(),
  model: nonempty.optional(),
};
export const stewardArrangeInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("evidence"),
    ref: nonempty,
    ranks: z.array(z.int().positive()).max(maxStewardSources).optional(),
    ...readingInput,
  }),
  z.strictObject({
    kind: z.literal("selections"),
    selections: z.array(selectionSchema).min(1).max(maxStewardSources),
    ...readingInput,
  }),
]);
export const stewardReadInput = z.strictObject({ ref: nonempty });
const readingData = z.strictObject({
  brief: readingBriefSchema,
  evidence: artifactRefSchema.optional(),
  markdown: z.string(),
});
export const stewardResultSchema = readingData.extend({
  ref: artifactRefSchema,
  sources: z.record(z.string(), z.array(selectionSchema)),
});
export type StewardResult = z.output<typeof stewardResultSchema>;
export type StewardArrange = z.input<typeof stewardArrangeInput>;

type Staff = {
  tasks: ApplicationTasks;
  materials: Materials;
  results: Results;
  wave: Pick<Wave, "readEvidence">;
};

/** Steward writes an independent result whose model inputs retain the exact source graph. */
export function createSteward({ tasks, materials, results, wave }: Staff) {
  async function read(
    raw: z.input<typeof stewardReadInput>,
    call?: CallOptions,
  ): Promise<StewardResult> {
    const { ref: identifier } = parseValue(stewardReadInput, raw, "input.invalid");
    const ref = materials.resolve(identifier);
    const result = await results.read(ref, call);
    if (result.producer.kind !== "model" || result.producer.name !== stewardTaskId) {
      throw appError("steward.result_invalid", { details: { ref } });
    }
    const data = parseValue(readingData, result.value, "steward.result_invalid");
    const sources = Object.fromEntries(
      result.inputs
        .filter((input) => input.key !== undefined)
        .map((input) => {
          const coverage = input.coverage?.delivered;
          const supplied = coverage?.length
            ? coverage.map(({ sourceRange }, index) =>
                sourceRange === null
                  ? input.source
                  : sourceRange.kind === "timePoint"
                    ? input.delivered[index]!
                    : { ref: input.source.ref, range: sourceRange },
              )
            : [input.source];
          return [input.key!, supplied];
        }),
    );
    return { ref, ...data, sources };
  }

  return {
    read,
    async arrange(raw: StewardArrange, call?: CallOptions): Promise<StewardResult> {
      const input = parseValue(stewardArrangeInput, raw, "input.invalid");
      const packet =
        input.kind === "evidence" ? await wave.readEvidence({ ref: input.ref }, call) : undefined;
      let selected: Selection[];
      if (input.kind === "selections") {
        selected = input.selections;
      } else {
        const hits = packet!.view.hits;
        const ranks =
          input.ranks ?? hits.slice(0, maxStewardSources).map((_hit, index) => index + 1);
        selected = ranks.map((rank) => {
          const hit = hits[rank - 1];
          if (!hit)
            throw appError("nous.wave_evidence_rank_missing", {
              details: { ref: packet!.ref, rank },
            });
          return hit.selection;
        });
      }
      const unique = [
        ...new Map(
          selected.map((item) => [item.ref + "#" + selectionRangeKey(item.range), item]),
        ).values(),
      ];
      if (!unique.length) throw appError("steward.sources_required");
      const generated = await tasks.run(
        {
          task: stewardTaskId,
          variables: {
            query: packet?.view.query ?? null,
            purpose: input.purpose,
            language: input.language ?? null,
          },
          materials: unique.map((selection) => ({ source: selection, role: "primary" })),
          ...(input.model === undefined ? {} : { model: input.model }),
        },
        call,
      );
      const brief = parseValue(readingBriefSchema, generated.value, "model.output_invalid");
      const markdown = [
        "# " + brief.title,
        ...brief.items.map((item) =>
          [item.markdown, ...item.sourceKeys.map((key) => `[${key}](source:${key})`)].join(" "),
        ),
      ].join("\n\n");
      const sourceInputs = [...generated.inputs];
      if (packet)
        sourceInputs.push({
          source: { result: packet.ref },
          delivered: [resultValueSelection(packet.ref)],
          role: "context",
        });
      const saved = await results.save(
        {
          ...generated,
          inputs: sourceInputs,
          value: parseJson({ brief, markdown, ...(packet ? { evidence: packet.ref } : {}) }),
          files: [
            {
              name: "reading.md",
              material: { bytes: new TextEncoder().encode(markdown), mediaType: "text/markdown" },
              sourceIndices: [
                ...new Set(
                  brief.items
                    .flatMap((item) => item.sourceKeys)
                    .map((key) => generated.inputs.findIndex((entry) => entry.key === key)),
                ),
              ],
            },
          ],
        },
        call,
      );
      return read({ ref: saved.ref }, call);
    },
  };
}
