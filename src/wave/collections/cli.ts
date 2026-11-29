import { realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { appError, parseValue } from "@themelios/core";
import { nonnegativeInt, readCliInput, type CliWiring } from "@themelios/transports/cli";
import type { Command } from "commander";
import type { NousApi } from "../../app.js";
import { collectionManifest } from "./contracts.js";
import { collectionOperation } from "./operations.js";

const repeated = (value: string, prior: string[] = []) => [...prior, value];

export function mountWaveTools(tools: Command, { cwd, invoke }: CliWiring<NousApi>) {
  const wave = tools.command("wave").description("Build and search independent Wave collections.");
  wave
    .command("build")
    .requiredOption("--manifest <file>")
    .option("--model <binding>", "embedding binding for semantic and topology retrieval")
    .option("--space <binding>", "embedding binding or the declared space's configured binding")
    .action(({ manifest, model, space }: Record<string, string>) =>
      invoke(collectionOperation.build, async (max) => {
        if (model && space && model !== space)
          throw appError("input.invalid", { details: { reason: "Choose one model binding" } });
        const path =
          manifest === "-"
            ? "-"
            : await realpath(resolve(cwd, manifest!)).catch((cause) => {
                throw appError("input.unreadable", { details: { source: manifest! }, cause });
              });
        const value = parseValue(
          collectionManifest,
          await readCliInput(path, cwd, max),
          "input.invalid",
        );
        const base = path === "-" ? cwd : dirname(path);
        const files = Object.fromEntries(
          value.documents.flatMap(({ key, input }) =>
            input.file === undefined ? [] : [[key, resolve(base, input.file)]],
          ),
        );
        return { manifest: value, files, model: model ?? space };
      }),
    );
  wave
    .command("query <snapshot> [text]")
    .option("--mode <mode>", "lexical, dense, tagmemo, rivermemo, hybrid, or dtsc")
    .option("--program <name>", "named retrieval program")
    .option("--expression <file>", "typed retrieval expression JSON")
    .option("--aspect <text>", "independent query aspect", repeated)
    .option("--prefer <text>", "preferred candidate concept or terms", repeated)
    .option("--avoid <text>", "candidate concept or terms to place later", repeated)
    .option("--sort <axis,order>", "sort by an exact time axis")
    .option("--context <file>")
    .option("--core <concept>", "exact concept key", repeated)
    .option("--cue <text>", "query cue", repeated)
    .option("--thinking-stages <file>")
    .option("--filter <file>")
    .option("--vector-ref <file>")
    .option("--candidate-pool <file>")
    .option("--candidate-set <file>", "fixed candidate set")
    .option("--top-k <count>", "maximum results", nonnegativeInt)
    .option("--grouping <grouping>")
    .option("--passages-per-group <count>", "passage limit per group", nonnegativeInt)
    .option("--counterevidence")
    .option("--explore", "compute grounded Thinking routes")
    .option("--budget <amount>", "delivery budget", nonnegativeInt)
    .option("--budget-unit <unit>", "characters, bytes, or tokens")
    .option("--explain")
    .action(
      (
        snapshot: string,
        text: string | undefined,
        options: {
          mode?: string;
          context?: string;
          core?: string[];
          cue?: string[];
          thinkingStages?: string;
          filter?: string;
          vectorRef?: string;
          candidatePool?: string;
          topK?: number;
          grouping?: string;
          passagesPerGroup?: number;
          counterevidence?: boolean;
          explore?: boolean;
          explain?: boolean;
          program?: string;
          expression?: string;
          aspect?: string[];
          prefer?: string[];
          avoid?: string[];
          sort?: string;
          candidateSet?: string;
          budget?: number;
          budgetUnit?: string;
        },
      ) =>
        invoke(
          collectionOperation.query,
          async (max) => {
            const read = (path?: string) =>
              path === undefined ? undefined : readCliInput(path, cwd, max);
            return {
              snapshot,
              text,
              mode: options.mode,
              context: await read(options.context),
              core_concepts: options.core,
              program: options.program,
              expression: await read(options.expression),
              aspects: options.aspect,
              prefer: options.prefer,
              avoid: options.avoid,
              sort: options.sort,
              cues: options.cue?.map((text) => ({ label: text, description: text })),
              thinking_stages: await read(options.thinkingStages),
              candidate_filter: await read(options.filter),
              vector: await read(options.vectorRef),
              candidate_pool: await read(options.candidateSet ?? options.candidatePool),
              top_k: options.topK,
              grouping: options.grouping,
              passages_per_group: options.passagesPerGroup,
              include_counterevidence: options.counterevidence,
              explore: options.explore,
              include_trace: options.explain,
              ...(options.budget !== undefined && {
                delivery_budget: { amount: options.budget, unit: options.budgetUnit },
              }),
            };
          },
          { presentation: !options.explain },
        ),
    );
  wave
    .command("read <snapshot> <candidate>")
    .option("--sources")
    .action((snapshot: string, candidate: string, { sources }: { sources?: boolean }) =>
      invoke(collectionOperation.read, () => ({ snapshot, candidate, sources })),
    );
  wave
    .command("inspect <snapshot>")
    .option("--concept <key>", "concept or neighborhood key", repeated)
    .action((snapshot: string, { concept }: { concept?: string[] }) =>
      invoke(collectionOperation.inspect, () => ({ snapshot, concepts: concept })),
    );
  wave.command("segment <snapshot> <context>").action((snapshot: string, context: string) =>
    invoke(collectionOperation.segment, async (max) => ({
      snapshot,
      fragments: await readCliInput(context, cwd, max),
    })),
  );
  wave
    .command("cleanup")
    .option("--keep-recent <count>", "older snapshots retained per collection", nonnegativeInt)
    .option("--retain <snapshot>", "snapshot to retain", repeated)
    .action(({ keepRecent, retain }) =>
      invoke(collectionOperation.cleanup, () => ({ keepRecent, retain })),
    );
  wave.command("status").action(() => invoke(collectionOperation.status, () => ({})));
  wave
    .command("current <collection>")
    .action((snapshot: string) => invoke(collectionOperation.current, () => ({ snapshot })));
}
