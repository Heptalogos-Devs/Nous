#!/usr/bin/env bun
import { resolve } from "node:path";
import { appError } from "@themelios/core";
import { Installation } from "@themelios/runtime";
import { standardPermission, type Principal } from "@themelios/runtime/operations";
import { runApplicationCli } from "@themelios/transports";
import { createNousApplication } from "../app/module.ts";
import { allNousOperations } from "../app/operations.ts";
import { openEditor } from "./edit.ts";
import { serveNous } from "../server.ts";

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
        serve: serveNous,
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
          for (const kind of ["journal", "note"] as const) {
            const existing = wiring.program.commands.find((command) => command.name() === kind);
            const group = existing ?? wiring.program.command(kind);
            group
              .command("edit [target]")
              .description(
                `Open ${kind} text in the configured editor and save it on the original revision.`,
              )
              .option("--resume <session>", "commit an existing recovery session")
              .option("--namespace <name>", "namespace name or identifier")
              .action(
                async (
                  target: string | undefined,
                  opts: { resume?: string; namespace?: string },
                ) => {
                  wiring.permission("edit.commit");
                  if (opts.resume) {
                    const session = resolve(wiring.cwd, opts.resume);
                    const saved = await wiring.session((api, ctx) =>
                      api.editor.commit({ session, kind }, ctx.options),
                    );
                    await wiring.emit(saved);
                    await wiring.session((api) => api.editor.finish({ session }));
                    return;
                  }
                  if (!target) {
                    throw appError("nous.edit_session_invalid", { details: { reason: "missing target" } });
                  }
                  const started = await wiring.session((api, ctx) =>
                    api.editor.begin(
                      {
                        kind,
                        target,
                        ...(opts.namespace ? { namespace: opts.namespace } : {}),
                      },
                      ctx.options,
                    ),
                  );
                  if (!started.command) {
                    throw appError("nous.editor_missing", {
                      details: { file: started.file, session: started.session },
                    });
                  }
                  await openEditor(started.command, started.file);
                  const saved = await wiring.session((api, ctx) =>
                    api.editor.commit({ session: started.session, kind }, ctx.options),
                  );
                  await wiring.emit(saved);
                  await wiring.session((api) => api.editor.finish({ session: started.session }));
                },
              );
          }
        },
      },
    );
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
