import { materialOperationIds, type ArtifactInfo, type TextBlock } from "@themelios/content";
import { appError, textRangeSchema } from "@themelios/core";
import { cliInputError, readCliInput, type CliWiring } from "@themelios/transports/cli";
import type { Command } from "commander";
import type { NousApi } from "../app.js";
import type { AfterWrite, RecordView } from "../manuscripts/index.js";
import { nousOperation } from "../operations.js";
import { writingOperation } from "../writing-operations.js";
import {
  metadata,
  metadataRequest,
  scope,
  sourceChoices,
  sources,
  type MetadataOptions,
  type Scope,
  type SourceOptions,
} from "./input.js";
import { selectToolArtifact } from "./model-tools.js";

type WritingFlags = Scope &
  SourceOptions & {
    model?: string;
    save?: boolean;
    draft?: boolean;
    stream?: boolean;
    instruction?: string;
  };
interface EditFlags extends WritingFlags {
  blocks?: string;
  scopes?: string;
  feedback?: string[];
  feedbackMappings?: string;
  intent?: string;
  reason?: string;
}
interface MaintenanceFlags {
  add(command: Command): Command;
  request(options: unknown): AfterWrite | undefined;
}

function writingFlags(command: Command) {
  return sources(scope(command))
    .option("--model <binding>", "model binding")
    .option("--save", "adopt the generated draft")
    .option("--draft", "save only the draft")
    .option("--stream", "stream model output");
}

function correction(command: Command) {
  return command
    .option("--intent <kind>", "edit or correction")
    .option("--reason <text>", "reason for the revision")
    .option("--feedback <ref...>", "feedback addressed by this edit")
    .option(
      "--feedback-mappings <path>",
      "JSON object mapping feedback from a prior revision to notes",
    );
}

/** Named shell entry points use the same saved writing operations as the SDK. */
export function mountWritingCli(
  wiring: CliWiring<NousApi>,
  parent: Command,
  kind: "note" | "journal",
  maintenance: MaintenanceFlags,
) {
  async function common(options: WritingFlags, max: number) {
    if (options.save && options.draft) return cliInputError("Choose --save or --draft");
    const after = maintenance.request(options);
    return {
      namespace: options.namespace,
      model: options.model,
      sources: await sourceChoices(options, wiring.cwd, max),
      adoption: options.save ? "save" : "draft",
      ...(after && { after }),
    };
  }
  const invoke = (options: WritingFlags, create: (max: number) => Promise<unknown>) =>
    wiring.invoke(options.stream ? writingOperation.stream : writingOperation.generate, create);
  const change = async (options: EditFlags, max: number) => ({
    ...(options.intent && { changeKind: options.intent }),
    ...(options.reason && { reason: options.reason }),
    ...(options.feedback && { feedbackRefs: options.feedback }),
    ...(options.feedbackMappings && {
      feedbackMappings: await readCliInput(options.feedbackMappings, wiring.cwd, max),
    }),
  });

  maintenance
    .add(
      correction(
        writingFlags(
          parent
            .command("revise <base>")
            .description("Propose changes within exact manuscript ranges."),
        ),
      ),
    )
    .option("--instruction <text>", "changes to make")
    .option("--blocks <keys>", "comma-separated body blocks such as B1,B3")
    .option("--scopes <path>", "JSON array of UTF-8 byte ranges")
    .action(async (base: string, input: EditFlags) => {
      const ranges = await editRanges(wiring, base, input);
      return invoke(input, async (max) => ({
        ...(await common(input, max)),
        ...(await change(input, max)),
        intent: "edit",
        base,
        instruction:
          input.instruction ??
          (input.feedback?.length
            ? "Apply the supplied feedback to the selected text."
            : cliInputError("Supply --instruction or --feedback")),
        targets: typeof ranges === "function" ? await ranges(max) : ranges,
      }));
    });
  if (kind !== "journal") return;
  maintenance
    .add(
      correction(
        writingFlags(
          parent.command("rewrite <base>").description("Rewrite an exact Journal revision."),
        ),
      ),
    )
    .requiredOption("--instruction <text>", "instructions for the complete rewrite")
    .action((base: string, input: EditFlags) =>
      invoke(input, async (max) => ({
        ...(await common(input, max)),
        ...(await change(input, max)),
        intent: "rewrite",
        base,
        instruction: input.instruction,
      })),
    );
  maintenance
    .add(
      metadata(
        writingFlags(
          parent
            .command("reflect <journals...>")
            .description("Write a new reflection from exact Journal revisions."),
        ),
      ),
    )
    .requiredOption("--topic <text>", "reflection topic")
    .option("--instruction <text>", "additional instructions")
    .action((journals: string[], input: WritingFlags & MetadataOptions & { topic: string }) =>
      invoke(input, async (max) => ({
        ...(await common(input, max)),
        ...metadataRequest(input),
        intent: "reflection",
        journals,
        topic: input.topic,
        instruction: input.instruction,
      })),
    );
  maintenance
    .add(
      metadata(
        writingFlags(
          wiring.program
            .command("journalize")
            .description("Write a new Journal from selected notes or materials."),
        ),
      ),
    )
    .option("--topic <text>", "topic for the new Journal")
    .option("--instruction <text>", "additional instructions")
    .option(
      "--file <path>",
      "import a file as a writing source; repeat to add more",
      (path, previous: string[] = []) => [...previous, path],
    )
    .action(async (input: WritingFlags & MetadataOptions & { topic?: string; file?: string[] }) => {
      const files: { target: string }[] = [];
      for (const file of input.file ?? [])
        files.push({ target: await selectToolArtifact(wiring, file) });
      return invoke(input, async (max) => {
        const selected = await common(input, max);
        return {
          ...selected,
          ...metadataRequest(input),
          intent: "new",
          topic: input.topic,
          instruction: input.instruction,
          sources: [...selected.sources, ...files],
        };
      });
    });
}

async function editRanges(wiring: CliWiring<NousApi>, target: string, options: EditFlags) {
  if (!target.includes("@")) throw appError("input.expected_required", { details: { target } });
  if (options.blocks && options.scopes) return cliInputError("Choose --blocks or --scopes");
  const { bodyRef } = await wiring.call<RecordView>(nousOperation.read, {
    target,
    namespace: options.namespace,
  });
  const scopePath = options.scopes;
  if (scopePath)
    return async (max: number) => {
      const selected = await readCliInput(scopePath, wiring.cwd, max);
      if (!Array.isArray(selected)) return cliInputError("Expected a JSON array of byte ranges");
      return selected.map((value: unknown) => {
        if (!value || typeof value !== "object") return cliInputError("Expected a byte range");
        if ("ref" in value && (value.ref !== bodyRef || !("range" in value)))
          return cliInputError("Every scoped selection must belong to the exact base artifact");
        const range = "range" in value ? value.range : value;
        if (!range || typeof range !== "object" || !("start" in range && "end" in range))
          return cliInputError("Expected start and end offsets");
        const parsed = textRangeSchema.safeParse({ start: range.start, end: range.end });
        if (!parsed.success) return cliInputError("Expected valid UTF-8 byte offsets");
        return parsed.data;
      });
    };
  if (options.blocks) {
    const blocks = await wiring.call<TextBlock[]>(materialOperationIds.structure, { ref: bodyRef });
    const positions = new Map(
      blocks.map(({ selection }, index) => [`B${index + 1}`, selection.range]),
    );
    return options.blocks.split(",").map((block) => {
      const range = positions.get(block.trim());
      if (range?.kind !== "text")
        throw appError("cognition.block_not_found", { details: { block } });
      return { start: range.start, end: range.end };
    });
  }
  const material = await wiring.call<ArtifactInfo>(materialOperationIds.inspect, { ref: bodyRef });
  return [{ start: 0, end: material.sizeBytes }];
}
