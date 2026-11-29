import { randomUUID } from "node:crypto";
import {
  appError,
  generateReadable60,
  mediaRangeFits,
  parseValue,
  selectionRangeKey,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import type { Manuscripts, NamespaceSelector } from "../manuscripts/index.js";
import type { createWave } from "../wave/index.js";
import {
  workRequests,
  workStateSchema,
  type WorkRef,
  type WorkRequest,
  type WorkRevision,
  type WorkState,
  type WorkUse,
  type WorkView,
} from "./contracts.js";
import { collectWorkContext } from "./context.js";
import { linkedSelections, renderWork, workSelections } from "./fields.js";

type Wave = ReturnType<typeof createWave>;
type Target = WorkRequest<"read">["target"];
type Expected = WorkRequest<"revise">["expected"];
type Address = { key: string; ordinal?: number; revision?: WorkRevision; work?: WorkRef };
interface WorkRow {
  id: string;
  namespace_id: string;
  identifier: string;
}
interface RevisionRow {
  id: string;
  ordinal: bigint;
  state_json: string;
  body_ref: string;
  fields_json: string;
  recorded_at: string;
}
interface UseRow {
  id: string;
  revision_id: string;
  ordinal: bigint;
  purpose: string;
  decision_key: string | null;
  selections_json: string;
  evidence_ref: string | null;
  ranks_json: string;
  reading_ref: string | null;
  recorded_at: string;
}

const slot = (value: Target): Address => {
  if (typeof value !== "string") {
    return "work" in value
      ? { key: value.work.id, ordinal: value.ordinal, revision: value, work: value.work }
      : { key: value.id, work: value };
  }
  const at = value.lastIndexOf("@");
  if (at < 0) return { key: value };
  const suffix = value.slice(at + 1);
  const ordinal = Number(suffix);
  if (at === 0 || !Number.isSafeInteger(ordinal) || ordinal < 1 || String(ordinal) !== suffix) {
    throw appError("input.invalid", { details: { target: value } });
  }
  return { key: value.slice(0, at), ordinal };
};

function revisionRef(work: WorkRef, row: { id: string; ordinal: bigint | number }): WorkRevision {
  return {
    work,
    id: row.id,
    ordinal: Number(row.ordinal),
    identifier: `${work.identifier}@${row.ordinal}`,
  };
}

interface WorkEnvironment {
  database: Database;
  materials: Materials;
  manuscripts: Pick<Manuscripts, "resolveNamespace">;
  wave: Pick<Wave, "readEvidence" | "followEvidence">;
  verifyReading: (ref: string, call?: CallOptions) => Promise<unknown>;
  instanceId: string;
}

export function createWork({
  database,
  materials,
  manuscripts,
  wave,
  verifyReading,
  instanceId,
}: WorkEnvironment) {
  function locate(sql: ReadSql, target: Target) {
    const address = slot(target);
    const row = sql
      .query<WorkRow, [string, string]>("SELECT * FROM nous_work WHERE id = ? OR identifier = ?")
      .get(address.key, address.key);
    if (!row) throw appError("work.not_found", { details: { target: address.key } });
    const ref: WorkRef = {
      instanceId,
      namespaceId: row.namespace_id,
      id: row.id,
      identifier: row.identifier,
    };
    if (
      address.work &&
      (address.work.instanceId !== ref.instanceId ||
        address.work.namespaceId !== ref.namespaceId ||
        address.work.identifier !== ref.identifier)
    )
      throw appError("work.target_mismatch", { details: { target: address.work.identifier } });
    const head = sql
      .query<RevisionRow, [string]>(
        "SELECT * FROM nous_work_revisions WHERE work_id = ? ORDER BY ordinal DESC LIMIT 1",
      )
      .get(ref.id)!;
    const selected =
      address.ordinal === undefined
        ? head
        : sql
            .query<RevisionRow, [string, number]>(
              "SELECT * FROM nous_work_revisions WHERE work_id = ? AND ordinal = ?",
            )
            .get(ref.id, address.ordinal);
    if (
      !selected ||
      (address.revision &&
        (address.revision.id !== selected.id ||
          address.revision.identifier !== revisionRef(ref, selected).identifier))
    ) {
      throw appError("work.revision_not_found", {
        details: { target: address.key, revision: address.ordinal ?? null },
      });
    }
    return { ref, selected, head, exact: address.ordinal !== undefined };
  }

  function namespaceFor(ref: WorkRef, selector?: NamespaceSelector) {
    const namespace = manuscripts.resolveNamespace({
      namespace: selector ?? { instanceId, id: ref.namespaceId },
    });
    if (namespace.ref.id !== ref.namespaceId) throw appError("cognition.namespace_mismatch");
    return namespace;
  }

  function locateInNamespace(target: Target, namespace?: NamespaceSelector) {
    const info = database.read(({ sql }) => locate(sql, target));
    namespaceFor(info.ref, namespace);
    return info;
  }

  function view(
    info: ReturnType<typeof locate>,
    namespace?: NamespaceSelector,
    call?: CallOptions,
  ): Promise<WorkView> {
    const { selected, ref, head } = info;
    const fields: WorkView["fields"] = workSelections(
      selected.body_ref,
      JSON.parse(selected.fields_json),
    );
    return materials.text(fields.body!, call).then((body) => ({
      ref,
      revision: revisionRef(ref, selected),
      currentRevision: revisionRef(ref, head),
      namespace: namespaceFor(ref, namespace),
      state: workStateSchema.parse(JSON.parse(selected.state_json)),
      body,
      artifact: selected.body_ref,
      fields,
      recordedAt: selected.recorded_at,
    }));
  }

  async function save(
    ref: WorkRef,
    expected: WorkRevision | undefined,
    state: WorkState,
    text: string,
    call?: CallOptions,
  ): Promise<WorkView> {
    const links = linkedSelections(state);
    await Promise.all(links.map((selection) => validateSelection(materials, selection, call)));
    const rendered = renderWork(state, text);
    const saved = await materials.adopt(
      { bytes: new TextEncoder().encode(rendered.body), mediaType: rendered.mediaType },
      (tx, material) => {
        if (expected) requireHead(tx, ref, expected);
        else
          tx.sql.run(
            "INSERT INTO nous_work VALUES (?, ?, ?)",
            ref.id,
            ref.namespaceId,
            ref.identifier,
          );
        const row: RevisionRow = {
          id: randomUUID(),
          ordinal: BigInt((expected?.ordinal ?? 0) + 1),
          body_ref: material.ref,
          state_json: JSON.stringify(state),
          fields_json: JSON.stringify(rendered.spans),
          recorded_at: tx.recordedAt,
        };
        tx.sql.run(
          "INSERT INTO nous_work_revisions VALUES (?, ?, ?, ?, ?, ?, ?)",
          row.id,
          ref.id,
          row.ordinal,
          row.state_json,
          row.body_ref,
          row.fields_json,
          row.recorded_at,
        );
        for (const link of new Set(links.map((value) => value.ref))) {
          tx.sql.run("INSERT INTO nous_work_links VALUES (?, ?)", row.id, link);
        }
        return row;
      },
      call,
    );
    return view({ ref, selected: saved, head: saved, exact: true }, undefined, call);
  }

  function requireHead(tx: WriteTransaction, ref: WorkRef, expected: WorkRevision) {
    const current = revisionRef(ref, locate(tx.sql, ref).head);
    if (current.id !== expected.id) {
      throw appError("work.revision_conflict", {
        details: { expected: expected.identifier, current: current.identifier },
      });
    }
  }

  function exactChange({ target, expected }: { target: Target; expected?: Expected }) {
    return database.read(({ sql }) => {
      const found = locate(sql, target);
      const base =
        expected === undefined
          ? found
          : locate(
              sql,
              typeof expected === "number" ? `${found.ref.identifier}@${expected}` : expected,
            );
      if (!base.exact)
        throw appError("input.expected_required", { details: { target: found.ref.identifier } });
      if (base.ref.id !== found.ref.id || (found.exact && found.selected.id !== base.selected.id)) {
        throw appError("work.target_mismatch", { details: { target: found.ref.identifier } });
      }
      if (found.head.id !== base.selected.id) {
        throw appError("work.revision_conflict", {
          details: {
            expected: revisionRef(found.ref, base.selected).identifier,
            current: revisionRef(found.ref, found.head).identifier,
          },
        });
      }
      return base;
    });
  }

  function read(raw: WorkRequest<"read">, call?: CallOptions) {
    const { target, namespace } = parseValue(workRequests.read, raw, "input.invalid");
    return view(
      database.read(({ sql }) => locate(sql, target)),
      namespace,
      call,
    );
  }

  function useFrom(row: UseRow, ref: WorkRef): WorkUse {
    return {
      id: row.id,
      revision: revisionRef(ref, { id: row.revision_id, ordinal: row.ordinal }),
      purpose: row.purpose,
      ...(row.decision_key === null ? {} : { decisionKey: row.decision_key }),
      ...(row.evidence_ref === null ? {} : { evidence: row.evidence_ref }),
      ...(row.reading_ref === null ? {} : { reading: row.reading_ref }),
      selections: JSON.parse(row.selections_json),
      ranks: JSON.parse(row.ranks_json),
      recordedAt: row.recorded_at,
    };
  }

  async function uses(raw: WorkRequest<"uses">): Promise<WorkUse[]> {
    const { target, namespace, limit } = parseValue(workRequests.uses, raw, "input.invalid");
    const info = locateInNamespace(target, namespace);
    const revision = info.exact ? info.selected.id : null;
    return database.read(({ sql }) =>
      sql
        .query<UseRow, [string, string | null, string | null, number]>(
          `SELECT u.*, r.ordinal FROM nous_work_uses u JOIN nous_work_revisions r ON r.id = u.revision_id
         WHERE r.work_id = ? AND (? IS NULL OR u.revision_id = ?) ORDER BY u.recorded_at DESC, u.id DESC LIMIT ?`,
        )
        .all(info.ref.id, revision, revision, limit)
        .map((row) => useFrom(row, info.ref)),
    );
  }

  return {
    async create(raw: WorkRequest<"create">, call?: CallOptions) {
      const { state, body = "", namespace } = parseValue(workRequests.create, raw, "input.invalid");
      const scope = manuscripts.resolveNamespace({ namespace });
      const ref = {
        id: randomUUID(),
        instanceId,
        namespaceId: scope.ref.id,
        identifier: `work(${generateReadable60()})`,
      };
      return save(ref, undefined, state, body, call);
    },
    read,
    async history(raw: WorkRequest<"history">) {
      const { target, namespace } = parseValue(workRequests.history, raw, "input.invalid");
      const { ref } = locateInNamespace(target, namespace);
      return database.read(({ sql }) =>
        sql
          .query<RevisionRow, [string]>(
            "SELECT * FROM nous_work_revisions WHERE work_id = ? ORDER BY ordinal DESC",
          )
          .all(ref.id)
          .map((row) => revisionRef(ref, row)),
      );
    },
    async revise(raw: WorkRequest<"revise">, call?: CallOptions) {
      const input = parseValue(workRequests.revise, raw, "input.invalid");
      const base = await view(exactChange(input), input.namespace, call);
      return save(base.ref, base.revision, input.state, input.body ?? base.body, call);
    },
    async setActive(raw: WorkRequest<"setActive">, call?: CallOptions) {
      const input = parseValue(workRequests.setActive, raw, "input.invalid");
      const base = await view(exactChange(input), input.namespace, call);
      return save(
        base.ref,
        base.revision,
        { ...base.state, active: input.active },
        base.body,
        call,
      );
    },
    async recordUse(raw: WorkRequest<"recordUse">, call?: CallOptions): Promise<WorkUse> {
      const input = parseValue(workRequests.recordUse, raw, "input.invalid");
      const info = database.read(({ sql }) => locate(sql, input.revision));
      if (!info.exact)
        throw appError("input.expected_required", { details: { target: info.ref.identifier } });
      const base = await view(info, input.namespace, call);
      if (
        input.decisionKey !== undefined &&
        !base.state.decisions.some((decision) => decision.key === input.decisionKey)
      ) {
        throw appError("work.decision_not_found", { details: { key: input.decisionKey } });
      }
      const chosen = [...input.selections];
      const ranks = [...new Set(input.ranks)];
      if (input.evidence !== undefined) {
        const context = await wave.readEvidence({ ref: input.evidence }, call);
        if (context.view.namespace.ref.id !== base.namespace.ref.id)
          throw appError("cognition.namespace_mismatch");
        for (const rank of ranks) {
          chosen.push(
            (await wave.followEvidence({ ref: input.evidence, rank }, call)).passage.selection,
          );
        }
      }
      if (input.reading !== undefined) await verifyReading(input.reading, call);
      const selections = [
        ...new Map(
          chosen.map((value) => [value.ref + "#" + selectionRangeKey(value.range), value]),
        ).values(),
      ];
      await Promise.all(
        selections.map((selection) => validateSelection(materials, selection, call)),
      );
      return database.write((tx) => {
        const row: UseRow = {
          id: randomUUID(),
          revision_id: base.revision.id,
          ordinal: BigInt(base.revision.ordinal),
          purpose: input.purpose,
          decision_key: input.decisionKey ?? null,
          selections_json: JSON.stringify(selections),
          evidence_ref: input.evidence ?? null,
          ranks_json: JSON.stringify(ranks),
          reading_ref: input.reading ?? null,
          recorded_at: tx.recordedAt,
        };
        tx.sql.run(
          "INSERT INTO nous_work_uses VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          row.id,
          row.revision_id,
          row.purpose,
          row.decision_key,
          row.selections_json,
          row.evidence_ref,
          row.ranks_json,
          row.reading_ref,
          row.recorded_at,
        );
        for (const ref of new Set(selections.map((item) => item.ref))) {
          tx.sql.run("INSERT INTO nous_work_used_materials VALUES (?, ?)", row.id, ref);
        }
        return useFrom(row, base.ref);
      });
    },
    uses,
    async queryContext(raw: WorkRequest<"read">, call?: CallOptions) {
      const current = await read(raw, call);
      const recent = await uses({ target: current.revision, limit: 3 });
      return collectWorkContext(current, recent, materials, call);
    },
  };
}

async function validateSelection(materials: Materials, selection: Selection, call?: CallOptions) {
  const { extent } = materials.inspect(selection.ref);
  const range = selection.range;
  if (!range) return;
  if (range.kind === "text" || range.kind === "json") {
    await materials.text(selection, call);
  } else if (!mediaRangeFits(range, extent)) {
    throw appError("content.range_invalid", { details: { ref: selection.ref } });
  }
}
