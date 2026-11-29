import { defineOperation, standardPermission } from "@themelios/runtime/operations";
import {
  cognitiveMaintenanceOutcomeSchema,
  cognitiveMaintenanceRequestSchema,
  maintenanceJobRequestSchema,
  maintenanceJobSchema,
  maintenanceStartedSchema,
  type CognitiveMaintenance,
} from "./cognitive-maintenance.js";

export const cognitiveMaintenanceOperation = "cognition.maintainRevision";
export const startMaintenanceOperation = "cognition.startMaintenance";
const maintenanceStatusOperation = "cognition.maintenanceStatus";
export function cognitiveMaintenanceOperations<
  App extends { cognitiveMaintenance: CognitiveMaintenance },
>() {
  const define = defineOperation<App>();
  return [
    define({
      id: cognitiveMaintenanceOperation,
      description:
        "Annotate an exact manuscript revision or refresh its namespace's current retrieval index.",
      permission: standardPermission.write,
      input: cognitiveMaintenanceRequestSchema,
      output: cognitiveMaintenanceOutcomeSchema,
      http: [{ method: "POST", path: "/cognition/maintain-revision" }],
      execute: (app, request, ctx) =>
        app.cognitiveMaintenance.maintainRevision(request, ctx.options),
    }),
    define({
      id: startMaintenanceOperation,
      description: "Start maintenance in the running Nous session and return its job reference.",
      permission: standardPermission.write,
      input: cognitiveMaintenanceRequestSchema,
      output: maintenanceStartedSchema,
      http: [{ method: "POST", path: "/cognition/maintenance-jobs", status: 202 }],
      execute: (app, request, ctx) =>
        app.cognitiveMaintenance.startMaintenance(request, ctx.options),
    }),
    define({
      id: maintenanceStatusOperation,
      description: "Read maintenance progress or its final outcome from the running session.",
      permission: standardPermission.write,
      input: maintenanceJobRequestSchema,
      output: maintenanceJobSchema,
      http: [{ method: "GET", path: "/cognition/maintenance-jobs/:job", paramMap: { job: "job" } }],
      mcp: { readOnlyHint: true, idempotentHint: true },
      execute: (app, request) => app.cognitiveMaintenance.maintenanceStatus(request),
    }),
  ];
}
