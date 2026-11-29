import { basename, join, resolve } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { promptOperationIds, taskOperationIds } from "@themelios/application";
import { materialOperationIds, type ArtifactInfo } from "@themelios/content";
import {
  agentArtifactRefSchema,
  appError,
  artifactRefSchema,
  isTextMedia,
  type Range,
  type Selection,
} from "@themelios/core";
import { cliInputError, readCliInput, type CliWiring } from "@themelios/transports/cli";
import type { Command } from "commander";
import { parseArgsStringToArgv } from "string-argv";
import type { NousApi } from "../app.js";
import { mediaToolOperation } from "../media-tools/operations.js";
import type { PreviewSource, ToolSource } from "../model-tools/contracts.js";
import { modelToolOperation as operation } from "../model-tools/operations.js";

type Wiring = CliWiring<NousApi>;
type TextInputs = { input?: string[]; text?: string[] };
type Language = {
  task?: string;
  model?: string;
  question?: string;
  instructions?: string;
  schema?: string;
  documentMode?: string;
  withoutAudio?: boolean;
  perBatch?: boolean;
};
type MediaRanges = { pages?: string; from?: string; to?: string; crop?: string; range?: string[] };
const append = (value: string, previous: string[] = []) => [...previous, value];

function textInputs(command: Command) {
  return command
    .option("--input <file-or-ref>", "file or artifact reference; repeat for more inputs", append)
    .option(
      "--text <text>",
      "inline text after file and artifact inputs; repeat for more inputs",
      append,
    );
}

function languageOptions(command: Command) {
  return command
    .option("--model <binding>", "model binding")
    .option("--question <text>", "question for the selected materials")
    .option("--instructions <text>", "additional instructions")
    .option("--schema <path>", "structured output JSON Schema for custom-reading")
    .option("--document-mode <mode>", "PDF delivery mode: auto, text or visual")
    .option("--without-audio", "exclude video audio")
    .option("--per-batch", "answer each input or selected range independently");
}

export async function selectToolArtifact(wiring: Wiring, value: string): Promise<string> {
  if (artifactAddress(value)) return value;
  const file = Bun.file(resolve(wiring.cwd, value));
  if (!(await file.exists())) throw appError("input.file_not_found", { details: { file: value } });
  const accepted = await wiring.call<Selection>(
    materialOperationIds.accept,
    { name: basename(value) },
    { upload: file },
  );
  return accepted.ref;
}

function artifactAddress(value: string) {
  return (
    artifactRefSchema.safeParse(value).success || agentArtifactRefSchema.safeParse(value).success
  );
}

async function sources(wiring: Wiring, options: TextInputs): Promise<ToolSource[]> {
  const values: ToolSource[] = [];
  for (const input of options.input ?? [])
    values.push({ artifact: await selectToolArtifact(wiring, input) });
  for (const text of options.text ?? []) values.push({ text });
  return values;
}

async function previewSources(
  wiring: Wiring,
  options: TextInputs,
  max: number,
): Promise<PreviewSource[]> {
  const selected: PreviewSource[] = [];
  let remaining = max;
  for (const name of options.input ?? []) {
    if (artifactAddress(name)) {
      selected.push({ artifact: name });
      continue;
    }
    const file = Bun.file(resolve(wiring.cwd, name));
    if (!(await file.exists())) throw appError("input.file_not_found", { details: { file: name } });
    if (Math.ceil(file.size / 3) * 4 > remaining)
      throw appError("transport.request_too_large", { details: { maxJsonBytes: max } });
    const bytesBase64 = Buffer.from(await file.arrayBuffer()).toString("base64");
    remaining -= bytesBase64.length;
    if (remaining < 0)
      throw appError("transport.request_too_large", { details: { maxJsonBytes: max } });
    selected.push({ bytesBase64, name: basename(name) });
  }
  selected.push(...(options.text ?? []).map((text) => ({ text })));
  return selected;
}

async function language(wiring: Wiring, input: Language, max: number) {
  const { task, model, question, instructions, documentMode, withoutAudio, schema } = input;
  return {
    ...(task && { task }),
    ...(model && { model }),
    ...(question !== undefined && { question }),
    ...(instructions !== undefined && { instructions }),
    ...(documentMode && { documentMode }),
    ...(withoutAudio !== undefined && { withoutAudio }),
    ...(schema && { schema: await readCliInput(schema, wiring.cwd, max) }),
  };
}

export function mountModelTools(tools: Command, wiring: Wiring) {
  const model = tools
    .command("model")
    .description("Inspect model bindings, run probes and save model outputs.");
  model.command("list").action(() => wiring.invoke(operation.list, () => ({})));
  model
    .command("discover <connection>")
    .action((connection: string) => wiring.invoke(operation.discover, () => ({ connection })));
  model
    .command("probe <model>")
    .option("--input <file-or-ref>", "select a real material to test")
    .action(async (model: string, { input }: { input?: string }) => {
      const source = input ? { artifact: await selectToolArtifact(wiring, input) } : undefined;
      return wiring.invoke(operation.probe, () => ({ model, ...(source && { source }) }));
    });
  languageOptions(
    textInputs(
      model.command("run").requiredOption("--task <task>", "task using the actual inputs"),
    ),
  )
    .option("--stream", "stream text before saving the completed result")
    .option("--show-request", "display the actual prepared model request on stderr")
    .option("--details", "include the saved result and material facts")
    .action(
      async (
        input: Language &
          TextInputs & { stream?: boolean; showRequest?: boolean; details?: boolean },
      ) => {
        const selected = await sources(wiring, input);
        const observed = input.stream || input.showRequest;
        return wiring.invoke(
          observed ? operation.stream : operation.run,
          async (max) => ({
            ...(await language(wiring, input, max)),
            sources: selected,
            perBatch: input.perBatch ?? false,
            ...(observed && {
              streamText: input.stream ?? false,
              reportRequest: input.showRequest ?? false,
            }),
          }),
          {
            ...(input.details && { presentation: false }),
            ...(input.showRequest && {
              onProgress: (progress: import("@themelios/core").Progress) => {
                if (progress.stage !== "model.request") return false;
                process.stderr.write(JSON.stringify(progress.details) + "\n");
                return true;
              },
            }),
          },
        );
      },
    );
  mountPrompts(tools, wiring);
  mountContent(tools, wiring);
  mountMedia(tools, wiring);
  mountEmbeddings(tools, wiring);
}

function mountPrompts(tools: Command, wiring: Wiring) {
  const prompt = tools.command("prompt").description("Inspect, preview and edit prompt resources.");
  prompt.command("list").action(() => wiring.invoke(taskOperationIds.list, () => ({})));
  prompt
    .command("show <task>")
    .option("--origin <origin>", "selected, package or instance", "selected")
    .action((task: string, { origin }: { origin: string }) =>
      wiring.invoke(promptOperationIds.read, () => ({ task, origin })),
    );
  prompt
    .command("describe <prompt>")
    .option("--task <task>", "describe with this task contract")
    .action((prompt: string, { task }: { task?: string }) =>
      wiring.invoke(taskOperationIds.describe, () => ({ task: task ?? prompt })),
    );
  for (const [command, op] of [
    ["diff", promptOperationIds.diff],
    ["validate", promptOperationIds.validate],
    ["restore", promptOperationIds.reset],
  ] as const)
    prompt
      .command(`${command} <task>`)
      .action((task: string) => wiring.invoke(op, () => ({ task })));
  prompt
    .command("import <task> <directory>")
    .action((task: string, directory: string) =>
      importPrompt(wiring, task, resolve(wiring.cwd, directory)),
    );
  prompt
    .command("edit <task>")
    .option("--from-dir <directory>", "import edited Liquid files")
    .action(async (task: string, { fromDir }: { fromDir?: string }) => {
      if (fromDir) return importPrompt(wiring, task, resolve(wiring.cwd, fromDir));
      const current = await wiring.call<Awaited<ReturnType<NousApi["prompts"]["read"]>>>(
        promptOperationIds.read,
        { task },
      );
      const contract = await wiring.call<Awaited<ReturnType<NousApi["tasks"]["describe"]>>>(
        taskOperationIds.describe,
        { task },
      );
      const located = await (await wiring.instance()).locate();
      const directory = await mkdtemp(join(located.paths.cache, "prompt-edit-"));
      await Promise.all([
        Bun.write(join(directory, "system.md.liquid"), current.system),
        Bun.write(join(directory, "user.md.liquid"), current.user),
        Bun.write(join(directory, "CONTEXT.md"), `# ${contract.title}\n\n${contract.purpose}\n`),
        Bun.write(
          join(directory, "input-contract.json"),
          JSON.stringify(contract.inputSchema, null, 2),
        ),
        Bun.write(join(directory, "output-schema.json"), JSON.stringify(contract.output, null, 2)),
      ]);
      const command = process.env.VISUAL?.trim() || process.env.EDITOR?.trim();
      if (!command) throw appError("nous.editor_missing", { details: { directory } });
      const argv = parseArgsStringToArgv(command);
      const child = Bun.spawn(
        [...argv, join(directory, "system.md.liquid"), join(directory, "user.md.liquid")],
        {
          cwd: wiring.cwd,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
          ...(wiring.signal && { signal: wiring.signal }),
        },
      );
      const status = await child.exited;
      if (status !== 0) throw appError("nous.editor_failed", { details: { directory, status } });
      return importPrompt(wiring, task, directory);
    });
  languageOptions(
    textInputs(
      prompt.command("preview <prompt>").option("--task <task>", "preview with this task contract"),
    ),
  ).action(async (prompt: string, input: Language & TextInputs) => {
    return wiring.invoke(operation.preview, async (max) => ({
      ...(await language(wiring, input, max)),
      task: input.task ?? prompt,
      sources: await previewSources(wiring, input, max),
      mode: input.task || input.model ? "route" : "prompt",
      prompt,
      perBatch: input.perBatch ?? false,
    }));
  });
}

function importPrompt(wiring: Wiring, task: string, directory: string) {
  return wiring.invoke(promptOperationIds.import, async (max) => {
    let remaining = max;
    const templates: Partial<Record<"system" | "user", string>> = {};
    for (const role of ["system", "user"] as const) {
      const file = Bun.file(join(directory, `${role}.md.liquid`));
      if (!(await file.exists())) continue;
      if (file.size > remaining)
        throw appError("transport.request_too_large", { details: { maxJsonBytes: max } });
      const text = await file.text();
      remaining -= Buffer.byteLength(text);
      if (remaining < 0)
        throw appError("transport.request_too_large", { details: { maxJsonBytes: max } });
      templates[role] = text;
    }
    if (!Object.keys(templates).length)
      throw appError("prompt.resource_missing", { details: { task, directory } });
    return { task, templates };
  });
}

function mountContent(tools: Command, wiring: Wiring) {
  const content = tools.command("content").description("Import, read and export original content.");
  content
    .command("add <file>")
    .option("--media-type <type>", "explicit original media type")
    .option("--name <name>", "display name")
    .action((file: string, options: { mediaType?: string; name?: string }) =>
      wiring.invoke(
        materialOperationIds.accept,
        () => ({
          name: options.name ?? basename(file),
          ...(options.mediaType && { mediaType: options.mediaType }),
        }),
        { upload: Bun.file(resolve(wiring.cwd, file)) },
      ),
    );
  content.command("read <ref>").action(async (ref: string) => {
    const info = await wiring.call<ArtifactInfo>(materialOperationIds.inspect, { ref });
    if (isTextMedia(info.mediaType)) {
      const value = await wiring.call<{ text: string }>(materialOperationIds.text, {
        ref: info.ref,
        range: { kind: "text", start: 0, end: info.sizeBytes },
      });
      await wiring.emit(wiring.isJson() ? { ...info, text: value.text } : value.text);
    } else await wiring.emit(info);
  });
  content
    .command("export <ref>")
    .requiredOption("--output <path>", "new local destination")
    .action((ref: string, { output }: { output: string }) =>
      wiring.invoke(materialOperationIds.read, () => ({ ref }), {
        output: resolve(wiring.cwd, output),
      }),
    );
  tools
    .command("result")
    .description("Read model or media results and exact input material.")
    .command("read <ref>")
    .option("--sources", "expand original sources")
    .option("--no-sources", "omit original source expansion")
    .option("--details", "show complete result facts")
    .action(async (ref: string, { sources, details }: { sources: boolean; details?: boolean }) => {
      return wiring.invoke(
        operation.readResult,
        () => ({ ref, sources }),
        details ? { presentation: false } : {},
      );
    });
}

function mediaOptions(command: Command) {
  return command
    .option("--pages <pages>", "1-based page numbers and ranges, e.g. 2-4,6")
    .option("--from <seconds>", "start of the media selection in seconds")
    .option("--to <seconds>", "end of the media selection in seconds")
    .option("--crop <left,top,right,bottom>", "image crop coordinates in pixels");
}

function pages(value: string): Range[] {
  const spans: { start: number; end: number }[] = [];
  for (const part of value.split(",")) {
    const [left, right, ...excess] = part.split("-");
    const start = Number(left);
    const end = Number(right ?? left);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      end < start ||
      excess.length
    )
      throw appError("input.invalid", { details: { pages: value } });
    spans.push({ start, end: end + 1 });
  }
  const merged: { start: number; end: number }[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push(span);
  }
  return merged.map((range) => ({ kind: "pages", ...range }));
}

function seconds(value: string): number {
  const ms = Number(value) * 1000;
  if (!value.trim() || !Number.isFinite(ms) || ms < 0)
    return cliInputError("Media times must be nonnegative finite seconds");
  return ms;
}

async function ranges(wiring: Wiring, ref: string, options: MediaRanges): Promise<Range[]> {
  const { pages: p, crop, range, from, to } = options;
  if (
    Number(!!p) +
      Number(!!crop) +
      Number(!!range?.length) +
      Number(from !== undefined || to !== undefined) >
    1
  )
    return cliInputError("Choose page, crop, time or independent ranges");
  if (range?.length)
    return range.flatMap((value) => {
      if (value.startsWith("pages:")) return pages(value.slice("pages:".length));
      const [start, end, ...tail] = value.split(":");
      if (!start || !end || tail.length)
        return cliInputError("Use START:END seconds or pages:2-4,6 for --range");
      return [{ kind: "time", startMs: seconds(start), endMs: seconds(end) }];
    });
  if (p) return pages(p);
  if (crop) {
    const coords = crop.split(",").map(Number);
    if (coords.length !== 4 || coords.some((value) => !Number.isSafeInteger(value) || value < 0))
      return cliInputError("Use left,top,right,bottom pixel coordinates for --crop");
    const [x, y, endX, endY] = coords as [number, number, number, number];
    return [{ kind: "image", x, y, width: endX - x, height: endY - y }];
  }
  if (from === undefined && to === undefined) return [];
  let endMs = to === undefined ? undefined : seconds(to);
  if (endMs === undefined) {
    const { artifact } = await wiring.call<{ artifact: ArtifactInfo }>(mediaToolOperation.inspect, {
      source: { artifact: ref },
    });
    if (artifact.extent.kind !== "time")
      return cliInputError("Supply --to when the duration is unavailable");
    endMs = artifact.extent.durationMs;
  }
  return [{ kind: "time", startMs: from === undefined ? 0 : seconds(from), endMs }];
}

function mountMedia(tools: Command, wiring: Wiring) {
  const media = tools
    .command("media")
    .description("Inspect, analyze and transcribe selected media.");
  media.command("inspect <input>").action(async (input: string) => {
    const ref = await selectToolArtifact(wiring, input);
    return wiring.invoke(mediaToolOperation.inspect, () => ({ source: { artifact: ref } }));
  });
  languageOptions(
    mediaOptions(
      media
        .command("analyze <input>")
        .requiredOption(
          "--strategy <strategy>",
          "description_only, direct_structured or describe_then_structure",
        )
        .option("--task <task>", "structured extraction task")
        .option("--description-task <task>", "description task")
        .option("--description-model <binding>", "description model binding")
        .option("--description-result <ref>", "reuse an exact saved media description")
        .option("--range <range>", "independent START:END seconds or pages:2-4,6", append)
        .option("--details", "show exact media and coverage facts"),
    ),
  ).action(
    async (
      source: string,
      input: MediaRanges &
        Language & {
          strategy: string;
          descriptionTask?: string;
          descriptionModel?: string;
          descriptionResult?: string;
          details?: boolean;
        },
    ) => {
      const ref = await selectToolArtifact(wiring, source);
      const scopes = await ranges(wiring, ref, input);
      const make = async (max: number) => ({
        ...(await language(wiring, input, max)),
        source: { artifact: ref },
        strategy: input.strategy,
        ...(scopes.length && { ranges: scopes }),
        perBatch: input.perBatch === true || !!input.range?.length,
        ...(input.descriptionTask && { descriptionTask: input.descriptionTask }),
        ...(input.descriptionModel && { descriptionModel: input.descriptionModel }),
        ...(input.descriptionResult && { description: input.descriptionResult }),
      });
      return wiring.invoke(
        mediaToolOperation.analyze,
        make,
        input.details ? { presentation: false } : {},
      );
    },
  );
  mediaOptions(
    media
      .command("transcribe <input>")
      .requiredOption("--model <binding>", "transcription model binding")
      .option("--language <code>", "spoken language")
      .option("--hint <text>", "transcription hint")
      .option("--timestamps <kind>", "segment or word timestamps"),
  ).action(
    async (
      source: string,
      input: MediaRanges & { model: string; language?: string; hint?: string; timestamps?: string },
    ) => {
      const ref = await selectToolArtifact(wiring, source);
      const scopes = await ranges(wiring, ref, input);
      if (scopes.length > 1) return cliInputError("Select one transcription range at a time");
      const { model, language, hint, timestamps } = input;
      return wiring.invoke(mediaToolOperation.transcribe, () => ({
        source: { artifact: ref, ...(scopes[0] && { range: scopes[0] }) },
        model,
        ...(language && { language }),
        ...(hint && { hint }),
        ...(timestamps && { timestamps }),
      }));
    },
  );
}

function mountEmbeddings(tools: Command, wiring: Wiring) {
  const embedding = tools
    .command("embedding")
    .description("Measure embedding bindings and read saved vectors.");
  textInputs(
    embedding.command("probe <model>").option("--purpose <purpose>", "document or query"),
  ).action(async (model: string, input: TextInputs & { purpose?: string }) => {
    const selected = await sources(wiring, input);
    return wiring.invoke(operation.embeddingProbe, () => ({
      model,
      ...(input.purpose && { purpose: input.purpose }),
      sources: selected,
    }));
  });
  for (const [command, op] of [
    ["run", operation.embeddingRun],
    ["ensure", operation.embeddingEnsure],
  ] as const)
    textInputs(
      embedding
        .command(command)
        .option("--space <space>", "configured embedding space")
        .option("--model <binding>", "embedding binding")
        .requiredOption("--purpose <purpose>", "document or query")
        .option("--details", "show exact rows and result references"),
    ).action(
      async (
        options: TextInputs & {
          space?: string;
          model?: string;
          purpose: string;
          details?: boolean;
        },
      ) => {
        const { space, model, purpose, details } = options;
        const input = {
          ...(space && { space }),
          ...(model && { model }),
          purpose,
          sources: await sources(wiring, options),
        };
        return wiring.invoke(op, () => input, details ? { presentation: false } : {});
      },
    );
  embedding
    .command("inspect <input>")
    .description("Read a saved row from a JSON vector reference.")
    .action((input: string) =>
      wiring.invoke(operation.embeddingInspect, async (max) => ({
        ref: await readCliInput(input, wiring.cwd, max),
      })),
    );
}
