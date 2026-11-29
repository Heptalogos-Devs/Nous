import { resolve } from "node:path";
import { AppError } from "@themelios/core";
import { readOperationLog } from "@themelios/runtime/diagnostics";
import { configurationOperationIds as configOp } from "@themelios/runtime/operations";
import {
  cliInputError,
  jsonCliInput,
  nonnegativeInt,
  type CliWiring,
} from "@themelios/transports/cli";
import type { NousApi } from "../app.js";
import { runtimeOperation, runtimeTools as op } from "../runtime/operations.js";
import { nousSettings } from "../settings.js";

export function mountRuntimeCli(wiring: CliWiring<NousApi>) {
  const { program, invoke } = wiring;
  const runtime = program.command("runtime").description("Run the host or inspect its activity.");
  runtime
    .command("run")
    .description("Serve this instance and accept local CLI calls.")
    .action(() => wiring.serve());
  runtime
    .command("check")
    .description("Check active owners and available capabilities.")
    .option("--details", "include full retained diagnostics")
    .action((options: { details?: boolean }) =>
      invoke(op.check, () => options, { presentation: !options.details }),
    );
  runtime
    .command("logs")
    .description("Read retained events for a trace or operation prefix.")
    .requiredOption("--operation <id>", "trace reference or unique prefix")
    .action(async ({ operation }: { operation: string }) => {
      try {
        await invoke(op.logs, () => ({ operation }));
      } catch (cause) {
        if (!(cause instanceof AppError) || cause.code !== "config.invalid") throw cause;
        const instance = await (await wiring.instance()).locate();
        await wiring.emit(await readOperationLog(instance.paths.logs, operation, wiring.signal));
      }
    });
  const jobs = runtime.command("operations").description("Inspect, wait for or cancel host tasks.");
  jobs.command("list").action(() => invoke(runtimeOperation.list, () => ({})));
  for (const method of ["read", "wait", "cancel"] as const) {
    jobs
      .command(method + " <job>")
      .action((job: string) => invoke(runtimeOperation[method], () => ({ operationId: job })));
  }

  const config = program.command("config").description("Inspect or change instance settings.");
  config
    .command("list [path]")
    .action((path: string | undefined) => invoke(configOp.describe, () => ({ path })));
  config
    .command("show [path]")
    .option("--saved", "show explicit file layers")
    .option("--effective", "show the values a fresh session will use")
    .action(
      (
        path: string | undefined,
        { saved, effective }: { saved?: boolean; effective?: boolean },
      ) => {
        if ((saved && effective) || (path !== undefined && (saved || effective)))
          return cliInputError("Choose one configuration view or an exact path");
        return path === undefined
          ? invoke(op.configInspect, () => ({
              view: saved ? "saved" : effective ? "prospective" : "active",
            }))
          : invoke(configOp.explain, () => ({ path }));
      },
    );
  config
    .command("explain <path>")
    .action((path: string) => invoke(configOp.explain, () => ({ path })));
  config
    .command("set <path> <json>")
    .action((path: string, value: string) =>
      invoke(configOp.set, () => ({ path, value: jsonCliInput(value) })),
    );
  config.command("unset <path>").action((path: string) => invoke(configOp.unset, () => ({ path })));
  config
    .command("remove-resource <path>")
    .action((path: string) => invoke(op.configRemove, () => ({ path })));
  config.command("reload").action(() => invoke(configOp.reload, () => ({})));
  config
    .command("validate")
    .action(async () => wiring.emit(await (await wiring.instance()).validateConfiguration()));
  config
    .command("schema")
    .option("--output <path>", "save the schema to a new file")
    .action(async ({ output }: { output?: string }) => {
      const schema = nousSettings.jsonSchema();
      if (output === undefined) return wiring.emit(schema);
      const destination = resolve(wiring.cwd, output);
      const { ensureNewFile, publishOutput } = await import("@themelios/transports/cli");
      await ensureNewFile(destination);
      await publishOutput(destination, schema);
      await wiring.emit({ file: destination });
    });

  const time = program
    .command("time")
    .description("Parse explicit temporal values and read domain coordinates.");
  time
    .command("parse <value>")
    .option("--domain <id>", "registered time domain")
    .option("--timezone <zone>", "IANA time zone for local dates or times")
    .option("--fold <number>", "earlier (0) or later (1) during a clock overlap", nonnegativeInt)
    .action((value: string, options: { domain?: string; timezone?: string; fold?: number }) =>
      invoke(op.timeParse, () => ({ value, ...options })),
    );
  time.command("now").action(() => invoke(op.timeNow, () => ({})));
  time.command("domains").action(() => invoke(op.timeDomains, () => ({})));
}
