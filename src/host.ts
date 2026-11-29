import { createSecrets, type Session } from "@themelios/runtime";
import { standardPermission, type Principal } from "@themelios/runtime/operations";
import {
  cliServeMode,
  serveApplication,
  type ApplicationListeners,
  type CliServeMode,
} from "@themelios/transports";
import { materialOperationIds } from "@themelios/content";
import type { NousApi } from "./app.js";
import { nousOperations } from "./operations.js";
import type { NousSettings } from "./settings.js";

export const localPrincipal: Principal = Object.freeze({
  id: "local",
  permissions: Object.freeze(Object.values(standardPermission)),
});

export interface ServeNousOptions {
  readonly mode?: CliServeMode;
  readonly signal?: AbortSignal;
  readonly ready?: ApplicationListeners<NousApi>["ready"];
}

/** Publishes the same operation catalog through the configured local and remote transports. */
export async function serveNous(
  session: Session<NousApi, NousSettings>,
  options: ServeNousOptions = {},
) {
  session.api.cognitiveMaintenance.enableBackground();
  const settings = () => session.configuration.snapshot().transports;
  const { operations, http, grpc, mcp } = settings();
  const catalog = {
    operations: nousOperations(),
    ...(operations === undefined ? {} : { allowOperations: operations }),
  };
  const limits = () => ({ maxJsonBytes: settings().maxJsonBytes });
  const tools = {
    name: "Nous",
    resource: {
      name: "material",
      template: "nous://materials/{ref}" as const,
      operation: materialOperationIds.read,
      linksFrom: [materialOperationIds.accept, materialOperationIds.inspect],
    },
    agentRefs: (app: NousApi) => ({
      resolveRef: app.materials.resolve,
      formatRef: app.materials.agentRef,
    }),
  };
  const listeners: ApplicationListeners<NousApi> = {
    local: { operations: nousOperations({ local: true }), principal: localPrincipal, limits },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.ready === undefined ? {} : { ready: options.ready }),
  };
  if (options.mode === cliServeMode.stdio) {
    listeners.stdio = {
      ...catalog,
      ...tools,
      limits,
      principal: {
        ...localPrincipal,
        permissions: mcp.stdioPermissions ?? localPrincipal.permissions,
      },
    };
    return serveApplication(session, listeners);
  }

  const remote = {
    ...catalog,
    policy: () => {
      const current = settings();
      return {
        ...limits(),
        authTokens: current.authTokens,
        allowedHosts: current.http.allowedHosts,
        allowedOrigins: current.http.allowedOrigins,
      };
    },
    secrets: createSecrets({ baseDir: session.instance.paths.config }),
  };
  if (http.listen) {
    listeners.http = {
      address: http.listen,
      idleTimeoutSeconds: http.idleTimeoutSeconds,
      options: { ...remote, ...tools, enableMcp: mcp.http },
    };
  }
  if (grpc.listen) {
    listeners.grpc = {
      address: grpc.listen,
      options: remote,
      ...(grpc.tls === undefined ? {} : { tls: grpc.tls }),
    };
  }
  return serveApplication(session, listeners);
}
