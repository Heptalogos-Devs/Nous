import type { ApplicationApi } from "@themelios/application";
import type { CallOptions } from "@themelios/core";
import type { Models } from "@themelios/models";
import type { OpenEnvironment } from "@themelios/runtime";
import { readOperationLog, recentOperationProblems } from "@themelios/runtime/diagnostics";
import type { Database } from "@themelios/storage";
import type { Manuscripts } from "../manuscripts/index.js";
import type { NousSettings } from "../settings.js";

export interface RuntimeToolsContext {
  env: OpenEnvironment<NousSettings>;
  database: Database;
  models: () => Models;
  manuscripts: Manuscripts;
  api: ApplicationApi<NousSettings>;
}

function nativePackagePresent(): boolean {
  try {
    import.meta.resolve("@heptalogos/nexus");
    return true;
  } catch {
    return false;
  }
}

/** Checks active owners and retained diagnostics without sending a model request. */
export function createRuntimeTools({
  env,
  database,
  models,
  manuscripts,
  api,
}: RuntimeToolsContext) {
  return {
    async check(input: { details?: boolean | undefined }, call?: CallOptions) {
      const collection = manuscripts.captureIndex();
      const logging = env.settings.logging;
      const media = env.settings.preparation.media;
      if (logging.file) await env.diagnostics.flush();
      const near = logging.file
        ? await recentOperationProblems(env.paths.logs, 5, call?.signal)
        : [];
      const modelBindings = models()
        .list()
        .map(({ name, binding }) => ({
          name,
          connection: binding.connection,
          operations: binding.capabilities.operations,
          ...(binding.embeddingSpace ? { space: binding.embeddingSpace.id } : {}),
        }));
      const tasks = api.tasks.list(env.settings.locale);
      return {
        instanceId: env.instance.id,
        name: env.instance.name,
        state: "open" as const,
        configuration: env.configuration.status(),
        storage: { cut: database.cut(), objects: env.paths.objects, cache: env.paths.cache },
        timeDomains: database.listTimeDomains(),
        modelBindings,
        tasks: tasks.map(({ id }) => id),
        media: {
          ffmpeg: Bun.which(media.ffmpeg ?? "ffmpeg"),
          ffprobe: Bun.which(media.ffprobe ?? "ffprobe"),
        },
        retrieval: {
          namespace: collection.namespace.name,
          generation: collection.namespace.generation,
          searchable: collection.records.length,
          nexusInstalled: nativePackagePresent(),
        },
        execution: env.execution.status(),
        logging: {
          file: logging.file,
          directory: env.paths.logs,
          level: logging.level,
          capturesModelContent: logging.captureModelContent,
        },
        recentProblems: input.details
          ? near
          : near.map(({ traceId, operation, outcome, code }) => ({
              ...(traceId === undefined ? {} : { traceId }),
              ...(operation === undefined ? {} : { operation }),
              ...(outcome === undefined ? {} : { outcome }),
              ...(code === undefined ? {} : { code }),
            })),
      };
    },
    async logs(input: { operation: string }, call?: CallOptions) {
      await env.diagnostics.flush();
      return readOperationLog(env.paths.logs, input.operation, call?.signal);
    },
  };
}
