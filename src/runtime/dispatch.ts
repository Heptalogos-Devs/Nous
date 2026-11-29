import { mapFlowResult } from "@themelios/core";
import type { AnyOperation, OperationReport } from "@themelios/runtime/operations";
import type { NousApi } from "../app.js";
import { manuscriptMaintenanceSchema, revisionRefSchema } from "../manuscripts/index.js";

import { retrievalDeliveryResult } from "../steward/delivery.js";

function deliveryReport(value: object): OperationReport | undefined {
  if (!("evidence" in value && "status" in value)) return;
  const parsed = retrievalDeliveryResult.safeParse(value);
  if (!parsed.success) return;
  const delivery = parsed.data;
  return delivery.status === "partial"
    ? { issues: [delivery.issue], completedRefs: [delivery.evidence.ref] }
    : { issues: [], completedRefs: [delivery.evidence.ref, delivery.reading.ref] };
}

function maintenanceIssues(result: object) {
  const raw =
    "maintenance" in result
      ? result.maintenance
      : "annotation" in result && "refresh" in result
        ? { annotation: result.annotation, refresh: result.refresh }
        : undefined;
  const parsed = manuscriptMaintenanceSchema.safeParse(raw);
  return parsed.success
    ? [parsed.data.annotation, parsed.data.refresh].flatMap((step) =>
        step.status === "failed" ? [step.issue] : [],
      )
    : [];
}

function revisionReport(value: object): OperationReport | undefined {
  const result = "record" in value ? value.record : value;
  if (result === null || typeof result !== "object" || !("revision" in result)) return;
  const exact = revisionRefSchema.safeParse(result.revision);
  if (!exact.success) return;
  return { issues: maintenanceIssues(result), completedRefs: [exact.data.identifier] };
}

export function resultReport(value: unknown): OperationReport | undefined {
  if (value === null || typeof value !== "object") return;
  return deliveryReport(value) ?? revisionReport(value);
}

/** Both registered CLI and protocol calls cross the session's actual execution boundary. */
export function observeOperation(spec: AnyOperation<NousApi>): AnyOperation<NousApi> {
  if (
    spec.id.startsWith("runtime.") ||
    spec.id === "cognition.maintenanceStatus" ||
    spec.kind === "binary-read"
  )
    return spec;
  if (spec.kind === "stream")
    return {
      ...spec,
      execute(app, input, ctx) {
        return app.execution.flow(
          spec.id,
          (signal) =>
            mapFlowResult(
              spec.execute(app, input, { ...ctx, options: { ...ctx.options, signal } }),
              (value) => {
                const report = resultReport(value);
                if (report) app.execution.reportPartial(report);
                return value;
              },
            ),
          ctx.options,
        );
      },
    };
  return {
    ...spec,
    execute(app, input, ctx) {
      return app.execution.run(
        spec.id,
        async (signal) => {
          const value = await spec.execute(app, input, {
            ...ctx,
            options: { ...ctx.options, signal },
          });
          const report = resultReport(value);
          if (report) app.execution.reportPartial(report);
          return value;
        },
        ctx.options,
      );
    },
  };
}
