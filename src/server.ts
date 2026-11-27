import { createSecrets, type Session } from "@themelios/runtime";
import { standardPermission } from "@themelios/runtime/operations";
import {
  cliServeMode,
  serveApplication,
  type CliServeMode,
} from "@themelios/transports";
import { allNousOperations } from "./app/operations.ts";
import type { NousApi } from "./app/module.ts";
import type { NousSettings } from "./app/settings.ts";

const principal = {
  id: "local",
  permissions: [
    standardPermission.read,
    standardPermission.write,
    standardPermission.admin,
  ],
};

/** Serves the same operation directory over HTTP/MCP or MCP stdio. */
export async function serveNous(
  session: Session<NousApi, NousSettings>,
  mode: CliServeMode,
  signal?: AbortSignal,
): Promise<void> {
  const common = {
    name: "nous",
    operations: allNousOperations(),
    locale: () => session.configuration.snapshot().locale,
  };
  await serveApplication(session, {
    ...(signal ? { signal } : {}),
    ...(mode === cliServeMode.stdio
      ? { stdio: { ...common, principal } }
      : {
          http: {
            address: {
              host: "127.0.0.1",
              port: Number(process.env.NOUS_HTTP_PORT ?? "0"),
            },
            options: {
              ...common,
              enableMcp: true,
              secrets: createSecrets({ baseDir: session.instance.paths.config }),
              policy: () => ({
                maxJsonBytes: 12 * 1024 * 1024,
                authTokens: {
                  nous: {
                    secret: "env:NOUS_TOKEN",
                    permissions: [
                      standardPermission.read,
                      standardPermission.write,
                    ],
                  },
                },
                allowedHosts: ["localhost", "127.0.0.1"],
                allowedOrigins: [],
              }),
            },
          },
          ready: (endpoints: Readonly<Record<string, string>>) => {
            process.stderr.write(
              `${JSON.stringify({ event: "nous.ready", endpoints })}\n`,
            );
          },
        }),
  });
}
