#!/usr/bin/env bun
import { resultReport } from "../runtime/dispatch.js";
import { defaultInstallationRoot } from "../runtime/paths.js";
import { localPrincipal, serveNous } from "../host.js";
import { runApplicationCli } from "@themelios/transports/cli";
import { openNousInstallation } from "../app.js";
import { maintainNous } from "../maintenance.js";
import { nousOperations } from "../operations.js";
import { mountNousCli } from "./commands.js";

const cwd = process.cwd();
const installationRoot = defaultInstallationRoot(cwd);
const interruption = new AbortController();
const interrupt = () => interruption.abort("interrupted");
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);

try {
  process.exitCode = await runApplicationCli(
    openNousInstallation(installationRoot),
    process.argv.slice(2),
    {
      name: "nous",
      description: "Write, cite and find manuscripts.",
      cwd,
      useInstallation: openNousInstallation,
      principal: localPrincipal,
      signal: interruption.signal,
      operations: nousOperations({ local: true }),
      configure: mountNousCli,
      offline: maintainNous,
      limits: (session) => session.configuration.snapshot().transports,
      serve: (session, mode, signal) =>
        serveNous(session, {
          mode,
          ...(signal === undefined ? {} : { signal }),
          ready: (endpoints) =>
            process.stderr.write(JSON.stringify({ event: "nous.ready", endpoints }) + "\n"),
        }),
      mountOperationCommands: false,
      resultExitCode: (_id, value) => (resultReport(value)?.issues.length ? 3 : 0),
    },
  );
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
