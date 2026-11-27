#!/usr/bin/env bun
import { resolve } from "node:path";
import { Installation } from "@themelios/runtime";
import { standardPermission, type Principal } from "@themelios/runtime/operations";
import { runApplicationCli } from "@themelios/transports";
import { createNousApplication } from "../app/module.ts";
import { allNousOperations } from "../app/operations.ts";

const localPrincipal: Principal = {
  id: "local",
  permissions: [
    standardPermission.read,
    standardPermission.write,
    standardPermission.admin,
  ],
};

const application = createNousApplication();

if (import.meta.main) {
  const controller = new AbortController();
  const stop = () => controller.abort("interrupted");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const cwd = process.cwd();
    const useInstallation = (root: string) =>
      Installation.at(resolve(cwd, root), application);
    process.exitCode = await runApplicationCli(
      useInstallation("."),
      process.argv.slice(2),
      {
        name: "nous",
        description: "Nous manuscripts, sources, and recall.",
        principal: localPrincipal,
        operations: allNousOperations(),
        cwd,
        signal: controller.signal,
        useInstallation,
        configure(wiring) {
          wiring.program
            .command("init")
            .description("Create an instance in the selected installation.")
            .option("--name <name>", "instance name", "default")
            .action(async (opts: { name: string }) => {
              const flags = wiring.program.opts<{ installation?: string }>();
              const selected = flags.installation
                ? useInstallation(resolve(wiring.cwd, flags.installation))
                : useInstallation(".");
              await wiring.emit(await selected.instance(opts.name).init());
            });
        },
      },
    );
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
