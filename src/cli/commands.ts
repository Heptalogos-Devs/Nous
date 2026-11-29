import {
  cliInputError,
  nonnegativeInt,
  readCliInput,
  type CliWiring,
} from "@themelios/transports/cli";
import type { Command } from "commander";
import { nousOperation as op } from "../operations.js";
import { mountQuery } from "./query.js";
import { writingOperation } from "../writing-operations.js";
import {
  cognitiveMaintenanceOperation,
  startMaintenanceOperation,
} from "../cognitive-maintenance-operation.js";
import type { AfterWrite } from "../manuscripts/index.js";
import type { NousApi } from "../app.js";
import { mountConcepts } from "./concepts.js";
import { mountCognitiveCli } from "./cognitive.js";
import { mountEditor } from "./editor.js";
import { mountRuntimeCli } from "./runtime.js";
import { mountTools } from "./tools.js";
import { mountWritingCli } from "./writing.js";
import {
  body,
  bodyText,
  byteRange,
  expected,
  metadata,
  metadataRequest,
  mutationRequest,
  scope,
  sourceChoices,
  sources,
  type BodyOptions,
  type MetadataOptions,
  type Scope,
  type SourceOptions,
} from "./input.js";

type Wiring = CliWiring<NousApi>;
type MaintenanceOptions = {
  annotate?: boolean;
  refresh?: boolean;
  annotationModel?: string;
  embeddingModel?: string;
  background?: boolean;
  inline?: boolean;
};
type Create = Scope &
  BodyOptions &
  SourceOptions &
  MetadataOptions &
  MaintenanceOptions & { remember?: boolean };
type Edit = Scope &
  SourceOptions &
  MaintenanceOptions & {
    expected?: string;
    reason?: string;
    correction?: boolean;
    clearSources?: boolean;
    feedback?: string[];
    feedbackMappings?: string;
  };

export function mountNousCli(wiring: Wiring) {
  const { program, cwd, invoke } = wiring;
  mountCognitiveCli(wiring);
  mountConcepts(wiring);
  mountTools(wiring);
  mountRuntimeCli(wiring);
  const instance = program.commands.find((command) => command.name() === "instance")!;
  instance
    .command("info")
    .aliases(["show", "current"])
    .description("Show the selected instance, its paths and lock owner.")
    .action(async () => wiring.emit(await (await wiring.instance()).inspect()));
  for (const kind of ["note", "journal"] as const) {
    const group = program
      .command(kind)
      .description(kind === "note" ? "Write and edit notes." : "Write and edit journals.");
    const command = maintenance(
      metadata(sources(body(scope(group.command(kind === "note" ? "add" : "create"))))),
    );
    if (kind === "note") command.option("--remember", "include the note in search");
    command.action((options: Create) =>
      invoke(kind === "note" ? op.addNote : op.createJournal, async (max) => ({
        ...metadataRequest(options),
        body: await bodyText(options, cwd, max),
        namespace: options.namespace,
        sources: await sourceChoices(options, cwd, max),
        after: maintenanceRequest(options),
        ...(kind === "note" ? { remember: options.remember } : {}),
      })),
    );
    mountEditor(wiring, group, kind);
    mountWritingCli(wiring, group, kind, {
      add: maintenance,
      request: (options) => maintenanceRequest(options as MaintenanceOptions),
    });
    if (kind === "journal") {
      mountDrafts(wiring, group);
      maintenance(
        scope(
          group
            .command("maintain <target>")
            .description("Annotate an exact revision and refresh its namespace."),
        ),
      ).action((target: string, options: Scope & MaintenanceOptions) => {
        const { execution, ...request } = maintenanceRequest(options) ?? {};
        return invoke(
          execution === "background" ? startMaintenanceOperation : cognitiveMaintenanceOperation,
          () => ({ target, namespace: options.namespace, ...request }),
        );
      });
    }
  }

  scope(
    program.command("read <target>").description("Read a current manuscript or an exact revision."),
  )
    .option("--sources", "expand exact citations")
    .option("--bytes <start:end>", "half-open UTF-8 byte range", byteRange)
    .action(
      (
        target: string,
        options: Scope & { sources?: boolean; bytes?: ReturnType<typeof byteRange> },
      ) =>
        invoke(op.read, () => ({
          target,
          namespace: options.namespace,
          sources: options.sources,
          range: options.bytes,
        })),
    );

  scope(program.command("list").description("List current manuscripts."))
    .option("--kind <kind>", "note or journal")
    .option("--archived", "show archived manuscripts")
    .option("--limit <number>", "maximum number of manuscripts", nonnegativeInt)
    .option("--offset <number>", "skip this many manuscripts", nonnegativeInt)
    .action((options: unknown) => invoke(op.list, () => options));

  scope(
    program.command("history <target>").description("List all revisions of a manuscript."),
  ).action((target: string, options: Scope) => invoke(op.history, () => ({ target, ...options })));
  scope(program.command("diff <left> <right>").description("Compare two exact revisions.")).action(
    (left: string, right: string, options: Scope) =>
      invoke(op.diff, () => ({ left, right, ...options })),
  );

  editCommand(
    metadata(
      body(
        program
          .command("replace <target>")
          .description("Replace a manuscript using an exact base revision."),
      ),
    ),
  ).action((target: string, options: Edit & BodyOptions & MetadataOptions) =>
    invoke(op.replace, async (max) => ({
      ...mutationRequest(options),
      ...metadataRequest(options),
      target,
      body: await bodyText(options, cwd, max),
      sourceChanges: await sourceChanges(options, cwd, max),
      after: maintenanceRequest(options),
      ...(await feedbackLinks(options, cwd, max)),
    })),
  );
  editCommand(
    program.command("patch <target>").description("Apply local edits to an exact base revision."),
  )
    .requiredOption("--changes <path>", "JSON array of exact edits; use - for standard input")
    .action((target: string, options: Edit & { changes: string }) =>
      invoke(op.patch, async (max) => ({
        ...mutationRequest(options),
        target,
        changes: await readCliInput(options.changes, cwd, max),
        sourceChanges: await sourceChanges(options, cwd, max),
        after: maintenanceRequest(options),
        ...(await feedbackLinks(options, cwd, max)),
      })),
    );

  for (const action of ["archive", "restore"] as const) {
    expected(
      scope(
        program
          .command(`${action} <target>`)
          .description(`${action === "archive" ? "Archive" : "Restore"} a manuscript.`),
      ),
    ).action((target: string, options: Edit) =>
      invoke(op[action], () => ({ target, ...withoutReason(options) })),
    );
  }
  expected(
    scope(
      program
        .command("recall <target> <state>")
        .description("Include a note in search or remove it."),
    ),
  ).action((target: string, state: string, options: Edit) => {
    if (state !== "on" && state !== "off") return cliInputError("Recall state must be on or off");
    return invoke(op.recall, () => ({
      target,
      ...withoutReason(options),
      enabled: state === "on",
    }));
  });

  mountQuery(wiring);
  const namespace = program.command("namespace").description("Manage manuscript namespaces.");
  namespace.command("list").action(() => invoke(op.listNamespaces, () => ({})));
  namespace
    .command("create <name>")
    .action((name: string) => invoke(op.createNamespace, () => ({ name })));
  namespace
    .command("rename <namespace> <name>")
    .action((namespace: string, name: string) =>
      invoke(op.renameNamespace, () => ({ namespace, name })),
    );
  namespace
    .command("use <namespace>")
    .alias("select")
    .action((namespace: string) => invoke(op.selectNamespace, () => ({ namespace })));

  scope(namespace.command("current").alias("read")).action((options: Scope) =>
    invoke(op.resolveNamespace, () => options),
  );
}

function editCommand(command: Command) {
  return feedbackFlags(maintenance(sources(expected(scope(command)))))
    .option("--reason <text>", "reason for the revision")
    .option("--correction", "mark the change as a correction")
    .option("--clear-sources", "discard previous citation bindings");
}

function feedbackFlags(command: Command): Command {
  return command
    .option("--feedback <ref...>", "feedback resolved by this revision")
    .option(
      "--feedback-mappings <path>",
      "JSON object mapping earlier feedback references to notes",
    );
}

function maintenance(command: Command): Command {
  return command
    .option("--annotate", "propose and adopt concept annotations after saving")
    .option("--refresh", "refresh the namespace retrieval index after saving")
    .option("--background", "let the running host own this maintenance")
    .option("--inline", "wait for maintenance in this call")
    .option("--annotation-model <binding>", "model used to annotate the revision")
    .option("--embedding-model <binding>", "model used to refresh document embeddings");
}

function maintenanceRequest(options: MaintenanceOptions): AfterWrite | undefined {
  const annotation = options.annotate || options.annotationModel;
  const refresh = options.refresh || options.embeddingModel;
  if (options.inline && options.background) return cliInputError("Choose --inline or --background");
  if (!annotation && !refresh) {
    if (options.background)
      return cliInputError("Select --annotate or --refresh for background maintenance");
    return undefined;
  }
  return {
    ...(options.background ? { execution: "background" } : {}),
    ...(annotation && { annotation: "run", annotationModel: options.annotationModel }),
    ...(refresh && { refresh: "run", embeddingModel: options.embeddingModel }),
  };
}

async function feedbackLinks(options: Edit, cwd: string, max: number) {
  return {
    feedbackRefs: options.feedback,
    feedbackMappings:
      options.feedbackMappings === undefined
        ? undefined
        : await readCliInput(options.feedbackMappings, cwd, max),
  };
}

function withoutReason(options: Edit) {
  const { namespace, expected } = mutationRequest(options);
  return { namespace, expected };
}

async function sourceChanges(options: Edit, cwd: string, max: number) {
  const add = await sourceChoices(options, cwd, max);
  return add.length > 0 || options.clearSources
    ? { preserve: !options.clearSources, add }
    : undefined;
}

function mountDrafts(wiring: Wiring, group: Command) {
  const { cwd, invoke } = wiring;
  const drafts = group.command("draft").description("Write, review and adopt drafts.");
  feedbackFlags(metadata(sources(body(scope(drafts.command("create"))))))
    .option("--base <revision>", "exact revision to be edited")
    .option("--intent <intent>", "new, edit, rewrite or reflection")
    .action((options: Create & Edit & { intent?: string; base?: string }) =>
      invoke(op.createDraft, async (max) => ({
        ...metadataRequest(options),
        body: await bodyText(options, cwd, max),
        namespace: options.namespace,
        intent: options.intent,
        base: options.base,
        sources: await sourceChoices(options, cwd, max),
        ...(await feedbackLinks(options, cwd, max)),
      })),
    );
  drafts
    .command("generate <input>")
    .description("Generate a journal draft from JSON input.")
    .action((input: string) =>
      invoke(writingOperation.generate, (max) => readCliInput(input, cwd, max)),
    );
  drafts
    .command("from-result <ref>")
    .description("Form a draft from a saved writing result.")
    .action((result: string) => invoke(writingOperation.fromResult, () => ({ result })));
  scope(drafts.command("read <draft>"))
    .option("--sources", "expand exact citations")
    .action((draft: string, options: Scope & { sources?: boolean }) =>
      invoke(op.readDraft, () => ({ draft, ...options })),
    );
  sources(body(scope(drafts.command("revise <draft>"))))
    .option("--clear-sources", "discard previous citation bindings")
    .action((draft: string, options: Edit & BodyOptions) =>
      invoke(op.reviseDraft, async (max) => ({
        draft,
        namespace: options.namespace,
        body: await bodyText(options, cwd, max),
        sourceChanges: await sourceChanges(options, cwd, max),
      })),
    );
  maintenance(scope(drafts.command("adopt <draft>")))
    .option("--title <text>", "title of the adopted manuscript")
    .option("--fork", "adopt as a new journal")
    .action(
      (draft: string, options: Scope & MaintenanceOptions & { title?: string; fork?: boolean }) =>
        invoke(op.adoptDraft, () => ({
          draft,
          namespace: options.namespace,
          title: options.title,
          fork: options.fork,
          after: maintenanceRequest(options),
        })),
    );
}
