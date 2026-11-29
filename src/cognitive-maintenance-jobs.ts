import { AsyncResource } from "node:async_hooks";
import { appError, toErrorInfo, type CallOptions } from "@themelios/core";
import type { Execution } from "@themelios/runtime";

const retainedOutcomes = 128;

/** Holds domain results keyed by the runtime's operation identifier. */
export function maintenanceJobs<Outcome>(execution: Execution) {
  const sessionScope = new AsyncResource("NousCognitiveMaintenance");
  const results = new Map<string, Outcome>();
  let active = 0;
  let enabled = false;
  return {
    enable() {
      enabled = true;
    },
    reserve() {
      if (!enabled) throw appError("cognition.maintenance_host_required");
      if (active >= retainedOutcomes)
        throw appError("cognition.maintenance_busy", { retryable: true });
      ++active;
      let started = false;
      let released = false;
      function release() {
        if (released) return;
        released = true;
        --active;
      }
      return {
        start(work: (signal: AbortSignal) => Promise<Outcome>, options?: CallOptions) {
          if (started || released) throw appError("internal.unexpected");
          started = true;
          const timeoutMs = options?.timeoutMs;
          let job: string;
          const task = sessionScope.runInAsyncScope(() =>
            execution.start(
              "cognition.maintainRevision",
              async (signal) => {
                const outcome = await work(signal);
                results.set(job, outcome);
                if (results.size > retainedOutcomes) results.delete(results.keys().next().value!);
                return outcome;
              },
              timeoutMs === undefined ? {} : { timeoutMs },
            ),
          );
          job = task.ref;
          void task.result.then(release, release);
          return { job: task.ref, status: "started" as const };
        },
        release() {
          if (!started) release();
        },
      };
    },
    read(job: string) {
      let operation;
      try {
        operation = execution.operations.read(job);
      } catch (cause) {
        throw appError("cognition.maintenance_job_not_found", { details: { job }, cause });
      }
      if (operation.operation !== "cognition.maintainRevision")
        throw appError("cognition.maintenance_job_not_found", { details: { job } });
      switch (operation.outcome) {
        case "running":
          return { job, status: "started" as const };
        case "success":
        case "partial": {
          const outcome = results.get(job);
          if (outcome === undefined)
            throw appError("cognition.maintenance_job_not_found", { details: { job } });
          return { job, status: "completed" as const, outcome: structuredClone(outcome) };
        }
        default:
          return {
            job,
            status:
              operation.outcome === "cancelled" ? ("cancelled" as const) : ("failed" as const),
            issue: operation.issue ?? toErrorInfo(appError("internal.unexpected")),
          };
      }
    },
  };
}
