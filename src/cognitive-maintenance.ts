import {
  appError,
  errorInfoSchema,
  parseValue,
  throwIfAborted,
  toErrorInfo,
  type CallOptions,
} from "@themelios/core";
import type { Execution } from "@themelios/runtime";
import { z } from "zod";
import type { ConceptServices } from "./concepts/index.js";
import {
  afterWriteSchema,
  manuscriptMaintenanceSchema,
  namespaceSelectorSchema,
  recordTargetSchema,
  revisionRefSchema,
  type AfterWrite,
  type ManuscriptMaintenanceOutcome,
  type Manuscripts,
  type RecordOutcome,
  type RevisionRef,
} from "./manuscripts/index.js";
import type { Wave } from "./wave/index.js";
import { maintenanceJobs } from "./cognitive-maintenance-jobs.js";

export const cognitiveMaintenanceRequestSchema = z.strictObject({
  target: recordTargetSchema,
  namespace: namespaceSelectorSchema.optional(),
  ...afterWriteSchema.omit({ execution: true }).shape,
});
export const cognitiveMaintenanceOutcomeSchema = manuscriptMaintenanceSchema.extend({
  revision: revisionRefSchema,
});
const jobRef = z.uuid();
export const maintenanceJobRequestSchema = z.strictObject({ job: jobRef });
export const maintenanceStartedSchema = maintenanceJobRequestSchema.extend({
  status: z.literal("started"),
});
export const maintenanceJobSchema = z.discriminatedUnion("status", [
  maintenanceStartedSchema,
  maintenanceJobRequestSchema.extend({
    status: z.literal("completed"),
    outcome: cognitiveMaintenanceOutcomeSchema,
  }),
  maintenanceJobRequestSchema.extend({ status: z.literal("failed"), issue: errorInfoSchema }),
  maintenanceJobRequestSchema.extend({ status: z.literal("cancelled"), issue: errorInfoSchema }),
]);

type MaintenanceRequest = z.input<typeof cognitiveMaintenanceRequestSchema>;
type MaintenanceOutcome = z.output<typeof cognitiveMaintenanceOutcomeSchema>;
type Step = ManuscriptMaintenanceOutcome["annotation"];
const skipped = { status: "not_requested" } as const;
const started = { status: "started" } as const;
const reserveBackground = Symbol("reserveBackground");

interface MaintenanceDependencies {
  manuscripts: Manuscripts;
  annotations: ConceptServices["annotations"];
  refresh: Wave["refresh"];
  execution: Execution;
}

function failed(cause: unknown): Step {
  return { status: "failed", issue: toErrorInfo(cause) };
}

/** Run independent post-commit work while preserving the exact saved manuscript. */
export function createCognitiveMaintenance({
  manuscripts,
  annotations,
  refresh,
  execution,
}: MaintenanceDependencies) {
  const jobs = maintenanceJobs<MaintenanceOutcome>(execution);

  async function resolve(raw: MaintenanceRequest, call?: CallOptions) {
    const input = parseValue(cognitiveMaintenanceRequestSchema, raw, "input.invalid");
    // A full typed reference already fixes the revision and namespace; string CLI
    // addresses are resolved once before either optional stage starts.
    let revision: RevisionRef;
    if (typeof input.target === "string" && input.target.includes("@")) {
      revision = (
        await manuscripts.read({ target: input.target, namespace: input.namespace }, call)
      ).revision;
    } else if (typeof input.target !== "string" && "record" in input.target) {
      revision = input.target;
    } else {
      throw appError("input.expected_required", {
        details: {
          target: typeof input.target === "string" ? input.target : input.target.identifier,
        },
      });
    }
    const namespace = { instanceId: revision.record.instanceId, id: revision.record.namespaceId };
    const selected = manuscripts.resolveNamespace({ namespace: input.namespace ?? namespace });
    if (selected.ref.id !== namespace.id) throw appError("cognition.namespace_mismatch");
    manuscripts.describeRevisions(selected.ref, [revision]);
    return { input, revision, namespace };
  }

  async function maintain(
    { input, revision, namespace }: Awaited<ReturnType<typeof resolve>>,
    call?: CallOptions,
  ): Promise<MaintenanceOutcome> {
    let annotation: Step = skipped;
    if (input.annotation === "run") {
      try {
        const previous =
          annotations.capture({ namespace, revisions: [revision] }).annotations[0]?.ref ?? null;
        const proposal = await annotations.propose(
          { target: revision, namespace: input.namespace, model: input.annotationModel },
          call,
        );
        const adopted = await annotations.adopt(
          { target: revision, result: proposal.resultRef, expectedActive: previous },
          call,
        );
        annotation = { status: "completed", ref: adopted.annotation.ref.identifier };
      } catch (cause) {
        annotation = failed(cause);
      }
    }
    let refreshed: Step = skipped;
    if (input.refresh === "run") {
      try {
        const view = await refresh({ namespace, model: input.embeddingModel }, call);
        refreshed = { status: "completed", records: view.records, embedded: view.embedded };
      } catch (cause) {
        refreshed = failed(cause);
      }
    }
    throwIfAborted(call?.signal);
    const issues = [annotation, refreshed].flatMap((step) =>
      step.status === "failed" ? [step.issue] : [],
    );
    execution.reportPartial({ issues, completedRefs: [revision.identifier] });
    return { revision, annotation, refresh: refreshed };
  }

  async function maintainRevision(
    input: MaintenanceRequest,
    call?: CallOptions,
  ): Promise<MaintenanceOutcome> {
    return maintain(await resolve(input, call), call);
  }

  return {
    maintainRevision,
    enableBackground: jobs.enable,
    [reserveBackground]: jobs.reserve,
    async startMaintenance(input: MaintenanceRequest, call?: CallOptions) {
      const ready = await resolve(input, call);
      if (ready.input.annotation !== "run" && ready.input.refresh !== "run")
        throw appError("input.invalid", { details: { reason: "select annotation or refresh" } });
      throwIfAborted(call?.signal);
      return jobs.reserve().start((signal) => maintain(ready, { signal }), call);
    },
    maintenanceStatus(raw: z.input<typeof maintenanceJobRequestSchema>) {
      return jobs.read(parseValue(maintenanceJobRequestSchema, raw, "input.invalid").job);
    },
  };
}

export type CognitiveMaintenance = ReturnType<typeof createCognitiveMaintenance>;

/** Product saves opt into maintenance; raw domain writes still own only their transaction. */
export function withCognitiveMaintenance(
  manuscripts: Manuscripts,
  maintenance: CognitiveMaintenance,
): Manuscripts {
  async function maintainSaved(
    saved: RecordOutcome,
    stages: Omit<AfterWrite, "execution">,
    reservation: ReturnType<CognitiveMaintenance[typeof reserveBackground]> | undefined,
    call?: CallOptions,
  ): Promise<RecordOutcome> {
    const input = { target: saved.revision, ...stages };
    try {
      if (reservation) {
        const { job } = reservation.start(
          (signal) => maintenance.maintainRevision(input, { signal }),
          call,
        );
        return { ...saved, maintenance: { job, ...stagesWithStatus(stages, started) } };
      }
      const { annotation, refresh } = await maintenance.maintainRevision(input, call);
      return { ...saved, maintenance: { annotation, refresh } };
    } catch (cause) {
      return { ...saved, maintenance: stagesWithStatus(stages, failed(cause)) };
    }
  }

  function afterSave<R extends { after?: AfterWrite | undefined }>(
    write: (request: R, call?: CallOptions) => Promise<RecordOutcome>,
  ) {
    return async (request: R, call?: CallOptions): Promise<RecordOutcome> => {
      const after = request.after;
      if (!after || (after.annotation !== "run" && after.refresh !== "run")) {
        if (after?.execution === "background")
          throw appError("input.invalid", { details: { reason: "select annotation or refresh" } });
        return write(request, call);
      }
      const { execution: mode, ...stages } = after;
      const reservation = mode === "background" ? maintenance[reserveBackground]() : undefined;
      try {
        const saved = await write(request, call);
        if (!saved.changed) return saved;
        return await maintainSaved(saved, stages, reservation, call);
      } finally {
        reservation?.release();
      }
    };
  }
  return {
    ...manuscripts,
    addNote: afterSave(manuscripts.addNote),
    createJournal: afterSave(manuscripts.createJournal),
    replace: afterSave(manuscripts.replace),
    apply: afterSave(manuscripts.apply),
    adoptDraft: afterSave(manuscripts.adoptDraft),
  };
}

function stagesWithStatus(
  stages: Omit<AfterWrite, "execution">,
  status: Step,
): ManuscriptMaintenanceOutcome {
  return {
    annotation: stages.annotation === "run" ? status : skipped,
    refresh: stages.refresh === "run" ? status : skipped,
  };
}
