import { join } from "node:path";
import { collectContent, verifyContent } from "@themelios/content";
import { appError, throwIfAborted } from "@themelios/core";
import { withOfflineInstance } from "@themelios/runtime";
import {
  backupStorage,
  Cas,
  Database,
  databaseFileName,
  restoreStorage,
  verifyStorage,
} from "@themelios/storage";
import type { OfflineRequest } from "@themelios/transports/cli";
import { nousApplicationId, nousFormatId } from "./app.js";

/** Applies shared storage maintenance to a closed Nous instance. */
export async function maintainNous(request: OfflineRequest) {
  const { instance, installationConfigPath } = request;
  const options = request.signal ? { signal: request.signal } : {};
  throwIfAborted(request.signal);

  if (request.action === "restore") {
    return restoreStorage({
      backup: requiredPath(request),
      destination: instance.root,
      applicationId: nousApplicationId,
      formatId: nousFormatId,
      installationConfigPath,
      ...options,
    });
  }
  if (request.action === "backup") {
    return backupStorage({
      destination: requiredPath(request),
      instanceRoot: instance.root,
      installationConfigPath,
      ...options,
    });
  }
  return withOfflineInstance(
    instance,
    async ({ paths }) => {
      const database = Database.open({
        path: join(paths.state, databaseFileName),
        formatId: nousFormatId,
        readonly: request.action === "verify",
      });
      try {
        const cas = await Cas.open(paths.objects);
        try {
          if (request.action === "collect") {
            return await collectContent(database, cas, {
              ...options,
              ...(request.retainSince === undefined ? {} : { retainSince: request.retainSince }),
            });
          }
          const report = await verifyStorage(database, cas, options);
          await verifyContent(database, cas, options);
          return report;
        } finally {
          await cas.close();
        }
      } finally {
        database.close();
      }
    },
    options,
  );
}

function requiredPath(request: OfflineRequest): string {
  if (request.path === undefined)
    throw appError("transport.invalid_request", { details: { action: request.action } });
  return request.path;
}
