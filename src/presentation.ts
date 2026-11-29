import type { OperationContext } from "@themelios/runtime/operations";
import type { NousApi } from "./app.js";
import type { RecordOutcome } from "./manuscripts/index.js";

export function presentSaved(outcome: RecordOutcome, app: NousApi, context: OperationContext) {
  const translate = (key: string, params?: Record<string, string | number>) =>
    app.localize(key, params, context.locale);
  const lines = [
    translate(outcome.changed ? "nous.saved" : "nous.unchanged", {
      ref: outcome.revision.identifier,
    }),
  ];
  if (outcome.maintenance) {
    if (outcome.maintenance.job)
      lines.push(translate("nous.maintenance_started", { job: outcome.maintenance.job }));
    for (const stage of ["annotation", "refresh"] as const) {
      const result = outcome.maintenance[stage];
      if (result.status === "completed") {
        lines.push(
          translate(`nous.${stage}_completed`, { result: result.ref ?? result.records ?? "" }),
        );
      } else if (result.status === "failed" && result.issue) {
        lines.push(translate(`nous.${stage}_failed`, { code: result.issue.code }));
      }
    }
  }
  return lines.join("\n");
}
