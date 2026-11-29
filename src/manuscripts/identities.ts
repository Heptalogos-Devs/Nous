import { createHash, randomUUID } from "node:crypto";
import { appError, generateReadable60, parseValue } from "@themelios/core";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import type { z } from "zod";
import {
  manuscriptRequests,
  type ExpectedRevision,
  type ManuscriptRequest,
  type Namespace,
  type NamespaceSelector,
  type RecordRef,
  type RecordTarget,
  type RevisionRef,
} from "./contracts.js";

interface NamespaceRow {
  id: string;
  name: string;
  generation: bigint;
}
export interface RecordRow {
  id: string;
  identifier: string;
  namespace_id: string;
  kind: RecordRef["kind"];
  head_id: string;
  archived: bigint;
  remember: bigint;
}

interface RevisionIdentity {
  id: string;
  ordinal: bigint;
  record_id: string;
}

export function request<S extends z.ZodType>(schema: S, value: z.input<S>): z.output<S> {
  return parseValue(schema as z.ZodType<z.output<S>>, value, "input.invalid");
}

export function fingerprintFor(key: string | undefined, parsed: unknown): string | undefined {
  return key === undefined
    ? undefined
    : createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
}

/** Readable identifiers use the same token codebook as Themelios Content. */
export function allocateIdentifier(
  prefix: "note" | "jrn" | "drf" | "con" | "ann",
  insert: (identifier: string) => boolean,
): string {
  for (let attempt = 0; attempt < 4; attempt++) {
    const identifier = `${prefix}(${generateReadable60()})`;
    if (insert(identifier)) return identifier;
  }
  throw appError("storage.identifier_exhausted");
}

function namespaceFrom(row: NamespaceRow, instanceId: string): Namespace {
  return { ref: { instanceId, id: row.id }, name: row.name, generation: Number(row.generation) };
}

export function namespaceIn(
  sql: ReadSql,
  instanceId: string,
  selector?: NamespaceSelector,
  bound?: RecordRef | { instanceId: string; namespaceId: string },
): Namespace {
  if (bound) checkInstance(bound.instanceId, instanceId);
  if (selector && typeof selector !== "string") checkInstance(selector.instanceId, instanceId);
  const selected = typeof selector === "string" ? selector : (selector?.id ?? bound?.namespaceId);
  const row =
    selected === undefined
      ? sql
          .query<NamespaceRow, []>(
            "SELECT n.* FROM nous_manuscript_settings s JOIN nous_namespaces n ON n.id = s.default_namespace_id WHERE s.singleton = 1",
          )
          .get()
      : sql
          .query<NamespaceRow, [string, string]>(
            "SELECT id, name, generation FROM nous_namespaces WHERE id = ? OR name = ?",
          )
          .get(selected, selected);
  if (!row)
    throw appError("cognition.namespace_not_found", { details: { namespace: selected ?? null } });
  if (bound && bound.namespaceId !== row.id)
    throw appError("cognition.namespace_mismatch", {
      details: { expected: row.id, actual: bound.namespaceId },
    });
  return namespaceFrom(row, instanceId);
}

function checkInstance(actual: string, expected: string): void {
  if (actual !== expected)
    throw appError("cognition.instance_mismatch", { details: { instanceId: actual } });
}

export function advanceGeneration(tx: WriteTransaction, ns: Namespace): Namespace {
  tx.sql.run("UPDATE nous_namespaces SET generation = generation + 1 WHERE id = ?", ns.ref.id);
  return { ...ns, generation: ns.generation + 1 };
}

export function namespaceOperations(database: Database, instanceId: string) {
  return {
    resolveNamespace(raw: ManuscriptRequest<"resolveNamespace"> = {}): Namespace {
      const { namespace } = request(manuscriptRequests.resolveNamespace, raw);
      return database.read(({ sql }) => namespaceIn(sql, instanceId, namespace));
    },
    listNamespaces(raw: ManuscriptRequest<"listNamespaces"> = {}): Namespace[] {
      request(manuscriptRequests.listNamespaces, raw);
      return database.read(({ sql }) =>
        sql
          .query<NamespaceRow, []>("SELECT id, name, generation FROM nous_namespaces ORDER BY name")
          .all()
          .map((row) => namespaceFrom(row, instanceId)),
      );
    },
    createNamespace(raw: ManuscriptRequest<"createNamespace">): Namespace {
      const { name } = request(manuscriptRequests.createNamespace, raw);
      return database.write(({ sql }) => {
        const id = randomUUID();
        if (
          !sql.run(
            "INSERT INTO nous_namespaces (id, name) VALUES (?, ?) ON CONFLICT (name) DO NOTHING",
            id,
            name,
          ).changes
        )
          throw appError("cognition.namespace_exists", { details: { name } });
        return namespaceIn(sql, instanceId, id);
      });
    },
    renameNamespace(raw: ManuscriptRequest<"renameNamespace">): Namespace {
      const { namespace, name } = request(manuscriptRequests.renameNamespace, raw);
      return database.write(({ sql }) => {
        const selected = namespaceIn(sql, instanceId, namespace);
        if (
          selected.name !== name &&
          !sql.run(
            "UPDATE OR IGNORE nous_namespaces SET name = ? WHERE id = ?",
            name,
            selected.ref.id,
          ).changes
        )
          throw appError("cognition.namespace_exists", { details: { name } });
        return { ...selected, name };
      });
    },
    selectNamespace(raw: ManuscriptRequest<"selectNamespace">): Namespace {
      const { namespace } = request(manuscriptRequests.selectNamespace, raw);
      return database.write(({ sql }) => {
        const selected = namespaceIn(sql, instanceId, namespace);
        sql.run(
          "UPDATE nous_manuscript_settings SET default_namespace_id = ? WHERE singleton = 1",
          selected.ref.id,
        );
        return selected;
      });
    },
  };
}

export function recordRef(row: RecordRow, instanceId: string): RecordRef {
  return {
    instanceId,
    namespaceId: row.namespace_id,
    id: row.id,
    identifier: row.identifier,
    kind: row.kind,
  };
}

export function revisionRef(
  record: RecordRef,
  row: Pick<RevisionIdentity, "id" | "ordinal">,
): RevisionRef {
  return {
    record,
    id: row.id,
    ordinal: Number(row.ordinal),
    identifier: `${record.identifier}@${row.ordinal}`,
  };
}

export function referenceRevision(sql: ReadSql, id: string, instanceId: string): RevisionRef {
  const row = sql
    .query<RecordRow & { revision_id: string; ordinal: bigint }, [string]>(
      `
    SELECT m.*, r.id AS revision_id, r.ordinal FROM nous_revisions r JOIN nous_manuscripts m ON m.id = r.record_id WHERE r.id = ?
  `,
    )
    .get(id);
  if (!row) throw appError("cognition.revision_not_found", { details: { revision: id } });
  return revisionRef(recordRef(row, instanceId), { id: row.revision_id, ordinal: row.ordinal });
}

export function splitTarget(target: string): { key: string; ordinal?: number } {
  const separator = target.lastIndexOf("@");
  if (separator < 0) return { key: target };
  const key = target.slice(0, separator);
  const suffix = target.slice(separator + 1);
  const ordinal = Number(suffix);
  if (!key || !Number.isSafeInteger(ordinal) || ordinal < 1 || String(ordinal) !== suffix)
    throw appError("input.invalid", {
      details: { target, reason: "expected a positive revision ordinal after @" },
    });
  return { key, ordinal };
}

export function recordTargetIn(
  sql: ReadSql,
  instanceId: string,
  target: RecordTarget,
  selector?: NamespaceSelector,
) {
  const exactRef = typeof target !== "string" && "record" in target ? target : undefined;
  const typed =
    typeof target === "string" ? undefined : "record" in target ? target.record : target;
  const address =
    typeof target === "string"
      ? splitTarget(target)
      : { key: typed!.id, ordinal: exactRef?.ordinal };
  const namespace = namespaceIn(sql, instanceId, selector, typed);
  const { id: namespaceId } = namespace.ref;
  const row = sql
    .query<RecordRow, [string, string]>(
      "SELECT * FROM nous_manuscripts WHERE id = ? OR identifier = ?",
    )
    .get(address.key, address.key);
  if (!row) throw appError("cognition.not_found", { details: { target: address.key } });
  if (row.namespace_id !== namespaceId)
    throw appError("cognition.namespace_mismatch", { details: { namespace: namespace.name } });
  const ref = recordRef(row, instanceId);
  if (typed && (typed.kind !== ref.kind || typed.identifier !== ref.identifier))
    throw appError("cognition.target_mismatch", { details: { target: typed.identifier } });
  const exact = address.ordinal === undefined ? undefined : byOrdinal(sql, ref, address.ordinal);
  if (exactRef && (exactRef.id !== exact?.id || exactRef.identifier !== exact.identifier))
    throw appError("cognition.revision_not_found", { details: { revision: exactRef.identifier } });
  return { row, ref, namespace, exact };
}

function byOrdinal(sql: ReadSql, record: RecordRef, ordinal: number): RevisionRef {
  const revision = sql
    .query<RevisionIdentity, [string, number]>(
      "SELECT id, ordinal, record_id FROM nous_revisions WHERE record_id = ? AND ordinal = ?",
    )
    .get(record.id, ordinal);
  if (!revision)
    throw appError("cognition.revision_not_found", {
      details: { revision: `${record.identifier}@${ordinal}` },
    });
  return revisionRef(record, revision);
}

/** Resolve the expected reference without treating the current head as an implicit base. */
export function expectedIn(
  sql: ReadSql,
  target: ReturnType<typeof recordTargetIn>,
  expected?: ExpectedRevision,
): RevisionRef {
  if (expected === undefined) {
    if (target.exact) return target.exact;
    throw appError("input.expected_required", { details: { target: target.ref.identifier } });
  }
  const supplied =
    typeof expected === "number"
      ? byOrdinal(sql, target.ref, expected)
      : recordTargetIn(sql, target.namespace.ref.instanceId, expected, target.namespace.ref).exact;
  if (!supplied)
    throw appError("input.expected_required", {
      details: { target: typeof expected === "string" ? expected : target.ref.identifier },
    });
  if (supplied.record.id !== target.ref.id || (target.exact && supplied.id !== target.exact.id))
    throw appError("cognition.target_mismatch", {
      details: {
        target: target.exact?.identifier ?? target.ref.identifier,
        expected: supplied.identifier,
      },
    });
  return supplied;
}

export function requireHead(sql: ReadSql, row: RecordRow, expected: RevisionRef): void {
  if (row.head_id === expected.id) return;
  const current = referenceRevision(sql, row.head_id, expected.record.instanceId);
  throw appError("cognition.revision_conflict", { details: { current, expected } });
}
