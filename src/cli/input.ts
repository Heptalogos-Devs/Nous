import { resolve } from "node:path";
import { appError, decodeUtf8, streamChunks } from "@themelios/core";
import { cliInputError, nonnegativeInt, readCliInput } from "@themelios/transports/cli";
import type { Command } from "commander";
import type { SourceChoice } from "../manuscripts/index.js";

export type Scope = { namespace?: string };
export type BodyOptions = {
  text?: string;
  file?: string;
  stdin?: boolean;
};
export type SourceOptions = {
  source?: string[];
  currentBasis?: string[];
  inspiration?: string[];
  sourcesFile?: string;
};
export type MetadataOptions = {
  title?: string;
  author?: string;
  purpose?: string;
  viewpoint?: string;
};

export const scope = (command: Command) =>
  command.option("--namespace <name>", "namespace name or identifier");

export const body = (command: Command) =>
  command
    .option("--text <text>", "Markdown text")
    .option("--file <path>", "read Markdown from a UTF-8 file")
    .option("--stdin", "read Markdown from standard input");

export const metadata = (command: Command) =>
  command
    .option("--title <text>", "explicit title")
    .option("--author <text>", "author")
    .option("--viewpoint <text>", "point of view")
    .option("--purpose <text>", "purpose of the manuscript");

export const sources = (command: Command) =>
  command
    .option("--source <ref...>", "ordinary source references")
    .option("--current-basis <ref...>", "source references supporting a current claim")
    .option("--inspiration <ref...>", "source references used as inspiration")
    .option("--sources-file <path>", "JSON source choices including exact byte ranges");

export const expected = (command: Command) =>
  command.option("--expected <ref>", "exact revision or revision ordinal");

export function mutationRequest(
  options: Scope & { expected?: string; reason?: string; correction?: boolean },
) {
  const ordinal = options.expected === undefined ? undefined : Number(options.expected);
  return {
    namespace: options.namespace,
    expected:
      ordinal !== undefined && Number.isSafeInteger(ordinal) && String(ordinal) === options.expected
        ? ordinal
        : options.expected,
    reason: options.reason,
    changeKind: options.correction ? ("correction" as const) : undefined,
  };
}

export function metadataRequest(options: MetadataOptions) {
  const { title, author, purpose, viewpoint } = options;
  return { title, author, purpose, viewpoint };
}

export async function sourceChoices(
  options: SourceOptions,
  cwd: string,
  max: number,
): Promise<unknown[]> {
  const entries = options.sourcesFile ? await readCliInput(options.sourcesFile, cwd, max) : [];
  if (!Array.isArray(entries)) return cliInputError("Expected a JSON array of source choices");
  const reference: SourceChoice[] = (options.source ?? []).map((target) => ({
    target,
    usage: "reference",
  }));
  const basis: SourceChoice[] = (options.currentBasis ?? []).map((target) => ({
    target,
    usage: "current_basis",
  }));
  const inspiration: SourceChoice[] = (options.inspiration ?? []).map((target) => ({
    target,
    usage: "inspiration",
  }));
  return [...reference, ...basis, ...inspiration, ...entries];
}

export async function bodyText(options: BodyOptions, cwd: string, max: number): Promise<string> {
  const { text, file, stdin } = options;
  if (Number(text !== undefined) + Number(file !== undefined) + Number(stdin === true) !== 1) {
    return cliInputError("Supply one of --text, --file or --stdin");
  }
  if (text !== undefined) {
    checkSize(Buffer.byteLength(text), max);
    return text;
  }
  if (file) {
    const source = Bun.file(resolve(cwd, file));
    checkSize(source.size, max);
    const bytes = new Uint8Array(await source.arrayBuffer());
    checkSize(bytes.byteLength, max);
    return decodeUtf8(bytes);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of streamChunks(Bun.stdin.stream())) {
    size += chunk.byteLength;
    checkSize(size, max);
    chunks.push(chunk);
  }
  return decodeUtf8(Buffer.concat(chunks, size));
}

function checkSize(size: number, max: number) {
  if (size > max) throw appError("transport.request_too_large", { details: { maxJsonBytes: max } });
}

export function byteRange(value: string) {
  const [start, end, ...rest] = value.split(":");
  if (start === undefined || end === undefined || rest.length > 0)
    return cliInputError("Use START:END for --bytes");
  return { start: nonnegativeInt(start), end: nonnegativeInt(end) };
}
