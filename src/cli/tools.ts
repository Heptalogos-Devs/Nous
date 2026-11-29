import { basename, resolve } from "node:path";
import { materialOperationIds } from "@themelios/content";
import { readCliInput, type CliWiring } from "@themelios/transports/cli";
import type { NousApi } from "../app.js";
import { nousOperations } from "../operations.js";
import { mountModelTools } from "./model-tools.js";
import { mountWaveTools } from "../wave/collections/cli.js";

export function mountTools(wiring: CliWiring<NousApi>) {
  const { program, cwd, invoke } = wiring;
  const tools = program
    .command("tools")
    .description("Inspect and invoke the application operations.");
  tools
    .command("list")
    .description("List operations shared by CLI, HTTP, MCP and gRPC.")
    .action(() => {
      const operations = nousOperations().map(({ id, description }) => ({ id, description }));
      return wiring.emit(
        wiring.isJson()
          ? operations
          : operations.map(({ id, description }) => id + "  " + description).join("\n"),
      );
    });
  tools
    .command("call <operation> [input]")
    .description("Call an operation with JSON input.")
    .action((id: string, input: string | undefined) =>
      invoke(id, (limit) => (input === undefined ? {} : readCliInput(input, cwd, limit))),
    );
  tools
    .command("add <file>")
    .description("Import a local file as a retained material.")
    .option("--media-type <type>", "explicit original media type")
    .option("--name <name>", "display name of the material")
    .action(async (file: string, input: { mediaType?: string; name?: string }) => {
      const selection = await wiring.call<import("@themelios/core").Selection>(
        materialOperationIds.accept,
        {
          name: input.name ?? basename(file),
          ...(input.mediaType && { mediaType: input.mediaType }),
        },
        { upload: Bun.file(resolve(cwd, file)) },
      );
      await wiring.emit(wiring.isJson() ? selection : selection.ref);
    });
  mountModelTools(tools, wiring);
  mountWaveTools(tools, wiring);
}
