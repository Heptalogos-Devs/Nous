import { appError, type Range } from "@themelios/core";
import type { ReadSql, WriteTransaction } from "@themelios/storage";
import { revisionRef } from "./identity.ts";
import type { RevisionView } from "./contracts.ts";
import { parseAxes, type ManuscriptTime } from "./time.ts";

export type Kind = "note" | "journal";
type Sql = { sql: ReadSql };

export interface NamespaceRow {
  id: bigint;
  identifier: string;
  name: string;
  generation: bigint;
}

export interface RevisionRow {
  recordId: bigint;
  recordIdentifier: string;
  namespaceId: bigint;
  namespaceIdentifier: string;
  namespaceName: string;
  kind: Kind;
  recall: number;
  archived: number;
  generation: bigint;
  headOrdinal: number;
  revisionId: bigint;
  revisionIdentifier: string;
  ordinal: number;
  title: string | null;
  bodyRef: string;
  author: string | null;
  viewpoint: string | null;
  purpose: string | null;
  time: ManuscriptTime;
  recordedAt: string;
  recordedSeq: bigint;
}

export interface SourceRow {
  ordinal: number;
  role: "reference" | "current_basis" | "inspiration";
  kind: "source" | "interpretation" | "hypothesis" | "imagination";
  groupId: bigint;
  groupIdentifier: string;
  roots: string[];
  targetKind: "revision" | "artifact";
  targetRecord: string | null;
  targetOrdinal: number | null;
  artifactRef: string | null;
  rangeJson: string | null;
  label: string | null;
}

export function num(value: bigint | number): number {
  const parsed = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(parsed)) {
    throw appError("nous.integer_range", { details: { value: String(value) } });
  }
  return parsed;
}

export function namespaceView(row: NamespaceRow) {
  return {
    identifier: row.identifier,
    name: row.name,
    generation: row.generation.toString(),
  };
}

export function findNamespace(tx: Sql, token: string, byIdentifier: boolean): NamespaceRow | undefined {
  return (
    tx.sql
      .query<NamespaceRow, [string]>(
        `SELECT id, identifier, name, generation FROM nous_namespaces WHERE ${byIdentifier ? "identifier" : "name"} = ?`,
      )
      .get(token) ?? undefined
  );
}

export function selectedNamespace(tx: Sql): NamespaceRow {
  const selected = tx.sql
    .query<NamespaceRow>(
      `SELECT n.id, n.identifier, n.name, n.generation
       FROM nous_namespace_selection s
       JOIN nous_namespaces n ON n.id = s.namespace_id
       WHERE s.singleton = 1`,
    )
    .get();
  if (selected) return selected;
  const fallback = findNamespace(tx, "default", false);
  if (!fallback) throw appError("nous.namespace_not_found", { details: { name: "default" } });
  return fallback;
}

const revisionSql = `
SELECT r.id AS record_id, r.identifier AS record_identifier, r.kind, r.recall, r.archived,
       r.head_ordinal, n.id AS namespace_id, n.identifier AS namespace_identifier,
       n.name AS namespace_name, n.generation, v.id AS revision_id,
       v.identifier AS revision_identifier, v.ordinal, v.title, v.body_ref, v.author,
       v.viewpoint, v.purpose, v.occurred_json, v.observed_json, v.formed_json,
       v.valid_json, v.recorded_at, v.recorded_seq
FROM nous_records r
JOIN nous_namespaces n ON n.id = r.namespace_id
JOIN nous_revisions v ON v.record_id = r.id AND v.ordinal = ?
WHERE r.identifier = ?`;

export function readRevision(tx: Sql, record: string, ordinal: number): RevisionRow {
  const row = tx.sql
    .query<
      {
        record_id: bigint;
        record_identifier: string;
        kind: Kind;
        recall: bigint;
        archived: bigint;
        head_ordinal: bigint;
        namespace_id: bigint;
        namespace_identifier: string;
        namespace_name: string;
        generation: bigint;
        revision_id: bigint;
        revision_identifier: string;
        ordinal: bigint;
        title: string | null;
        body_ref: string;
        author: string | null;
        viewpoint: string | null;
        purpose: string | null;
        occurred_json: string;
        observed_json: string;
        formed_json: string;
        valid_json: string;
        recorded_at: string;
        recorded_seq: bigint;
      },
      [number, string]
    >(revisionSql)
    .get(ordinal, record);
  if (!row) {
    throw appError("nous.revision_not_found", { details: { target: record, ordinal } });
  }
  return {
    recordId: row.record_id,
    recordIdentifier: row.record_identifier,
    namespaceId: row.namespace_id,
    namespaceIdentifier: row.namespace_identifier,
    namespaceName: row.namespace_name,
    kind: row.kind,
    recall: num(row.recall),
    archived: num(row.archived),
    generation: row.generation,
    headOrdinal: num(row.head_ordinal),
    revisionId: row.revision_id,
    revisionIdentifier: row.revision_identifier,
    ordinal: num(row.ordinal),
    title: row.title,
    bodyRef: row.body_ref,
    author: row.author,
    viewpoint: row.viewpoint,
    purpose: row.purpose,
    time: parseAxes(row),
    recordedAt: row.recorded_at,
    recordedSeq: row.recorded_seq,
  };
}

export function readSources(tx: Sql, revisionId: bigint): SourceRow[] {
  return tx.sql
    .query<
      {
        ordinal: bigint;
        role: SourceRow["role"];
        target_kind: SourceRow["targetKind"];
        target_record: string | null;
        target_ordinal: bigint | null;
        artifact_ref: string | null;
        range_json: string | null;
        label: string | null;
        group_id: bigint;
        group_identifier: string;
        group_kind: SourceRow["kind"];
        required_roots_json: string;
      },
      [bigint]
    >(
      `SELECT s.ordinal, s.role, s.target_kind, s.target_record, s.target_ordinal, s.artifact_ref,
              s.range_json, s.label, s.group_id, g.identifier AS group_identifier,
              g.kind AS group_kind, g.required_roots_json
       FROM nous_sources s JOIN nous_support_groups g ON g.id = s.group_id
       WHERE s.revision_id = ? ORDER BY s.ordinal`,
    )
    .all(revisionId)
    .map((row) => ({
      ordinal: num(row.ordinal),
      role: row.role,
      kind: row.group_kind,
      groupId: row.group_id,
      groupIdentifier: row.group_identifier,
      roots: JSON.parse(row.required_roots_json) as string[],
      targetKind: row.target_kind,
      targetRecord: row.target_record,
      targetOrdinal: row.target_ordinal === null ? null : num(row.target_ordinal),
      artifactRef: row.artifact_ref,
      rangeJson: row.range_json,
      label: row.label,
    }));
}

export function toView(row: RevisionRow): RevisionView {
  return {
    namespace: row.namespaceName,
    namespaceId: row.namespaceIdentifier,
    record: row.recordIdentifier,
    revision: row.revisionIdentifier,
    ordinal: row.ordinal,
    ref: revisionRef(row.recordIdentifier, row.ordinal),
    kind: row.kind,
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.author === null ? {} : { author: row.author }),
    ...(row.viewpoint === null ? {} : { viewpoint: row.viewpoint }),
    ...(row.purpose === null ? {} : { purpose: row.purpose }),
    recall: row.recall === 1,
    archived: row.archived === 1,
    bodyRef: row.bodyRef,
    recordedAt: row.recordedAt,
    recordedSeq: row.recordedSeq.toString(),
    currentOrdinal: row.headOrdinal,
    generation: row.generation.toString(),
  };
}

export function sourceView(row: SourceRow) {
  const range = row.rangeJson ? (JSON.parse(row.rangeJson) as Range) : undefined;
  return {
    ordinal: row.ordinal,
    role: row.role,
    kind: row.kind,
    group: row.groupIdentifier,
    roots: row.roots,
    target:
      row.targetKind === "artifact"
        ? (row.artifactRef ?? "")
        : revisionRef(row.targetRecord ?? "", row.targetOrdinal ?? 0),
    ...(range ? { range } : {}),
    ...(row.label ? { label: row.label } : {}),
  };
}

export function member(kind: Kind, recall: number, archived: number): boolean {
  return archived === 0 && (kind === "journal" || recall === 1);
}

export function bump(tx: WriteTransaction, namespaceId: bigint): void {
  tx.sql.run(
    "UPDATE nous_namespaces SET generation = generation + 1 WHERE id = ?",
    namespaceId,
  );
}
