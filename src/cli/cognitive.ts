import {
  cliInputError,
  nonnegativeInt,
  readCliInput,
  type CliWiring,
} from "@themelios/transports/cli";
import type { NousApi } from "../app.js";
import {
  feedbackOperation as feedback,
  stewardOperation as steward,
  workOperation as work,
} from "../cognitive-operations.js";
import { bodyText, byteRange, expected, mutationRequest, scope, type Scope } from "./input.js";

type Wiring = CliWiring<NousApi>;
type ChangeWork = Scope & { expected?: string; body?: string };

export function mountCognitiveCli(wiring: Wiring) {
  mountWork(wiring);
  mountFeedback(wiring);
  mountSteward(wiring);
}

function mountWork({ program, invoke, cwd }: Wiring) {
  const group = program
    .command("work")
    .description("Maintain work across sessions and record materials actually used.");
  scope(group.command("create <title> <objective>"))
    .option("--focus <text>", "current focus")
    .option("--body <path>", "read Markdown notes from a file")
    .action(
      (title: string, objective: string, options: Scope & { focus?: string; body?: string }) =>
        invoke(work.create, async (max) => ({
          namespace: options.namespace,
          state: { title, objective, focus: options.focus },
          body:
            options.body === undefined
              ? undefined
              : await bodyText({ file: options.body }, cwd, max),
        })),
    );
  scope(group.command("read <target>")).action((target: string, options: Scope) =>
    invoke(work.read, () => ({ target, ...options })),
  );
  scope(group.command("history <target>")).action((target: string, options: Scope) =>
    invoke(work.history, () => ({ target, ...options })),
  );
  expected(scope(group.command("revise <target> <state>")))
    .option("--body <path>", "replace the work notes with a Markdown file")
    .action((target: string, state: string, options: ChangeWork) =>
      invoke(work.revise, async (max) => ({
        target,
        ...basis(options),
        state: await readCliInput(state, cwd, max),
        body:
          options.body === undefined ? undefined : await bodyText({ file: options.body }, cwd, max),
      })),
    );
  expected(scope(group.command("set-active <target> <selections>"))).action(
    (target: string, selections: string, options: ChangeWork) =>
      invoke(work.setActive, async (max) => ({
        target,
        ...basis(options),
        active: await readCliInput(selections, cwd, max),
      })),
  );
  scope(group.command("record-use <revision> <purpose>"))
    .option("--selections <path>", "JSON array of exact selections actually used")
    .option("--evidence <ref>", "saved evidence")
    .option("--ranks <rank...>", "one-based evidence ranks actually used")
    .option("--reading <ref>", "saved reading brief used")
    .option("--decision <key>", "work decision informed by the material")
    .action(
      (
        revision: string,
        purpose: string,
        options: Scope & {
          selections?: string;
          evidence?: string;
          ranks?: string[];
          reading?: string;
          decision?: string;
        },
      ) =>
        invoke(work.recordUse, async (max) => ({
          revision,
          purpose,
          namespace: options.namespace,
          selections:
            options.selections === undefined
              ? undefined
              : await readCliInput(options.selections, cwd, max),
          evidence: options.evidence,
          ranks: options.ranks?.map(nonnegativeInt),
          reading: options.reading,
          decisionKey: options.decision,
        })),
    );
  scope(group.command("uses <target>"))
    .option("--limit <number>", "number of use records to show", nonnegativeInt)
    .action((target: string, options: Scope & { limit?: number }) =>
      invoke(work.uses, () => ({ target, ...options })),
    );
}

function basis(options: ChangeWork) {
  const { expected, namespace } = mutationRequest(options);
  return { expected, namespace };
}

function mountFeedback({ program, invoke }: Wiring) {
  const group = program
    .command("feedback")
    .description("Record and review exact manuscript or retrieval feedback.");
  scope(group.command("record [revision]"))
    .option("--evidence <ref>", "saved evidence to evaluate")
    .option("--rank <number>", "specific delivered evidence rank", nonnegativeInt)
    .option("--bytes <start:end>", "specific manuscript range", byteRange)
    .requiredOption("--category <category>", "usefulness, agreement, accuracy or retrieval")
    .option("--value <value>", "positive, negative or neutral")
    .option("--comment <text>", "feedback content")
    .option("--author <text>", "who recorded the feedback")
    .action(
      (
        revision: string | undefined,
        options: Scope & {
          evidence?: string;
          rank?: number;
          bytes?: ReturnType<typeof byteRange>;
          category: string;
          value?: string;
          comment?: string;
          author?: string;
        },
      ) => {
        const { evidence, rank, bytes, ...opinion } = options;
        if (
          Boolean(revision) === Boolean(evidence) ||
          (evidence && bytes) ||
          (revision && rank !== undefined)
        ) {
          return cliInputError(
            "Choose a revision with optional --bytes, or --evidence with optional --rank",
          );
        }
        const target = evidence
          ? { kind: "evidence", ref: evidence, rank }
          : { kind: "revision", revision, range: bytes };
        return invoke(feedback.record, () => ({ ...opinion, target }));
      },
    );
  scope(group.command("read <ref>")).action((ref: string, options: Scope) =>
    invoke(feedback.read, () => ({ ref, ...options })),
  );
  scope(group.command("list"))
    .option("--category <category>", "filter by category")
    .option("--limit <number>", "number of records", nonnegativeInt)
    .action((options: Scope & { category?: string; limit?: number }) =>
      invoke(feedback.list, () => options),
    );
  scope(group.command("resolve <ref> <action>"))
    .option("--note <text>", "review note")
    .option("--actor <text>", "who reviewed the feedback")
    .action((ref: string, action: string, options: Scope & { note?: string; actor?: string }) =>
      invoke(feedback.resolve, () => ({ ref, action, ...options })),
    );
}

function mountSteward({ program, invoke, cwd }: Wiring) {
  const group = program
    .command("steward")
    .description("Arrange exact evidence into a sourced reading brief.");
  group
    .command("arrange [evidence]")
    .requiredOption("--purpose <text>", "what the reading brief should help with")
    .option("--ranks <rank...>", "one-based evidence ranks to read")
    .option("--selections <path>", "JSON array of directly supplied selections")
    .option("--model <binding>", "configured writing model")
    .option("--language <language>", "language of the brief")
    .action(
      (
        ref: string | undefined,
        options: {
          purpose: string;
          ranks?: string[];
          selections?: string;
          model?: string;
          language?: string;
        },
      ) => {
        const { ranks, selections, ...instructions } = options;
        if (Boolean(ref) === Boolean(selections) || (selections && ranks)) {
          return cliInputError("Choose saved evidence or --selections");
        }
        return invoke(steward.arrange, async (max) =>
          ref
            ? { kind: "evidence", ref, ranks: ranks?.map(nonnegativeInt), ...instructions }
            : {
                kind: "selections",
                selections: await readCliInput(selections!, cwd, max),
                ...instructions,
              },
        );
      },
    );
  group.command("read <ref>").action((ref: string) => invoke(steward.read, () => ({ ref })));
}
