import {
  cliInputError,
  jsonCliInput,
  nonnegativeInt,
  readCliInput,
  type CliWiring,
} from "@themelios/transports/cli";
import type { NousApi } from "../app.js";
import { retrievalDeliveryOperation } from "../steward/delivery.js";
import { waveMode } from "../wave/index.js";
import { waveOperation } from "../wave-operations.js";
import { scope, type Scope } from "./input.js";

type Wiring = CliWiring<NousApi>;
interface QueryFlags extends Scope {
  mode: string;
  model?: string;
  snapshot?: string;
  work?: string;
  save?: boolean;
  limit?: number;
  topK?: number;
  purpose?: string;
  explain?: boolean;
  includeReview?: boolean;
  includeExploration?: boolean;
  excludeExploration?: boolean;
  context?: string;
  filter?: string;
  core?: string[];
  cue?: string[];
  steward?: "optional" | "required";
  readingModel?: string;
  readingLanguage?: string;
}

export function mountQuery(wiring: Wiring) {
  const { program, invoke, cwd } = wiring;
  scope(
    program
      .command("query <text>")
      .description("Find exact passages in the current or saved manuscript collection."),
  )
    .option("--mode <mode>", waveMode.options.join(", "), "lexical")
    .option("--model <binding>", "embedding model binding")
    .option("--snapshot <ref>", "query a saved capture")
    .option("--work <ref>", "include one work revision's context")
    .option("--limit <number>", "maximum manuscripts", nonnegativeInt)
    .option("--top-k <number>", "maximum manuscripts", nonnegativeInt)
    .option("--include-review", "include records awaiting review")
    .option("--include-exploration", "include exploratory records")
    .option("--exclude-exploration", "leave out exploratory records")
    .option("--context <file>", "typed context fragments in JSON")
    .option("--filter <file>", "typed retrieval filter in JSON")
    .option("--core <concept...>", "anchor concept meanings")
    .option("--cue <cue...>", "additional cue objects in JSON")
    .option("--purpose <text>", "what the evidence should help with")
    .option("--explain", "include ranking evidence")
    .option("--save", "save the exact delivered evidence")
    .option("--steward <mode>", "optional or required sourced reading")
    .option("--reading-model <binding>", "model for Steward")
    .option("--reading-language <locale>", "language for Steward")
    .action((text: string, opts: QueryFlags) => {
      const {
        save,
        topK,
        limit,
        core,
        cue,
        context,
        filter,
        includeExploration,
        excludeExploration,
        steward,
        readingModel,
        readingLanguage,
        ...input
      } = opts;
      if (limit !== undefined && topK !== undefined && limit !== topK)
        return cliInputError("Choose one result limit");
      if (includeExploration && excludeExploration)
        return cliInputError("Choose whether to include exploration");
      if (steward === undefined && (readingModel !== undefined || readingLanguage !== undefined))
        return cliInputError("Choose --steward when specifying reading settings");
      const operation = steward
        ? retrievalDeliveryOperation
        : save
          ? waveOperation.save
          : waveOperation.query;
      return invoke(
        operation,
        async (max) => ({
          ...(steward === undefined
            ? {}
            : {
                reading: {
                  mode: steward,
                  purpose: opts.purpose,
                  model: readingModel,
                  language: readingLanguage,
                },
              }),
          ...input,
          text,
          limit: limit ?? topK,
          includeExploration: includeExploration ? true : excludeExploration ? false : undefined,
          coreConcepts: core,
          cues: cue?.map((value) =>
            value.trimStart().startsWith("{")
              ? jsonCliInput(value)
              : { label: value, description: value },
          ),
          contextFragments:
            context === undefined ? undefined : await readCliInput(context, cwd, max),
          filter: filter === undefined ? undefined : await readCliInput(filter, cwd, max),
        }),
        { presentation: !opts.explain },
      );
    });
  const evidence = program
    .command("evidence")
    .description("Read saved evidence and follow its exact passages.");
  evidence
    .command("read <ref>")
    .action((ref: string) => invoke(waveOperation.read, () => ({ ref })));
  evidence
    .command("follow <ref> <rank>")
    .action((ref: string, rank: string) =>
      invoke(waveOperation.follow, () => ({ ref, rank: nonnegativeInt(rank) })),
    );
}
