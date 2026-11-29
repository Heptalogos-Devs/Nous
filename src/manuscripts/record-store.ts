import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { appError, utcPoint, type ArtifactRef } from "@themelios/core";
import type { ReadSql, WriteTransaction } from "@themelios/storage";
import {
  manuscriptMetadataSchema,
  type ManuscriptMetadata,
  type ManuscriptMetadataInput,
  type Namespace,
  type RecordOutcome,
  type RecordRef,
  type RevisionRef,
  type RevisionSummary,
} from "./contracts.js";
import {
  advanceGeneration,
  allocateIdentifier,
  recordRef,
  referenceRevision,
  requireHead,
  revisionRef,
  type RecordRow,
} from "./identities.js";
import { citationSetsIn } from "./sources.js";

interface RevisionRow extends RecordRow {
  revision_id: string;
  ordinal: bigint;
  parent_id: string | null;
  parent_ordinal: bigint | null;
  head_ordinal: bigint;
  document_id: string;
  body_ref: ArtifactRef;
  metadata_json: string;
  result_ref: ArtifactRef | null;
  change_kind: RevisionSummary["changeKind"];
  reason: string | null;
  recorded_at: string;
  committed_generation: bigint;
  needs_review: bigint;
}

const reviewedClosure = `
  WITH RECURSIVE review(revision_id) AS (
    SELECT invalidated_revision_id FROM nous_corrections
    UNION
    SELECT r.id FROM review
    JOIN nous_citation_bindings b ON b.owner_revision_id = review.revision_id AND b.usage = 'current_basis'
    JOIN nous_revisions r ON r.document_id = b.document_id
  )`;

const revisionsSelect = `${reviewedClosure}
  SELECT m.*, r.id AS revision_id, r.ordinal, r.parent_id, p.ordinal AS parent_ordinal,
    h.ordinal AS head_ordinal, r.document_id, d.body_ref, r.metadata_json, r.result_ref,
    r.change_kind, r.reason, t.recorded_at, r.committed_generation,
    EXISTS (SELECT 1 FROM review WHERE review.revision_id = r.id) AS needs_review
  FROM nous_revisions r
  JOIN nous_manuscripts m ON m.id = r.record_id
  JOIN nous_revisions h ON h.id = m.head_id
  JOIN nous_documents d ON d.id = r.document_id
  JOIN commits t ON t.seq = r.recorded_seq
  LEFT JOIN nous_revisions p ON p.id = r.parent_id
`;

function summariesIn(sql: ReadSql, ns: Namespace, rows: readonly RevisionRow[]): RevisionSummary[] {
  const citations = citationSetsIn(
    sql,
    ns,
    rows.map(({ document_id }) => document_id),
  );
  return rows.map((row) => {
    const ref = recordRef(row, ns.ref.instanceId);
    const archived = Boolean(row.archived);
    const remember = Boolean(row.remember);
    return {
      ...manuscriptMetadataSchema.parse(JSON.parse(row.metadata_json)),
      ref,
      revision: revisionRef(ref, { id: row.revision_id, ordinal: row.ordinal }),
      currentRevision: revisionRef(ref, { id: row.head_id, ordinal: row.head_ordinal }),
      ...(row.parent_id && {
        parent: revisionRef(ref, { id: row.parent_id, ordinal: row.parent_ordinal! }),
      }),
      namespace: ns,
      bodyRef: row.body_ref,
      committedGeneration: Number(row.committed_generation),
      recordedAt: row.recorded_at,
      changeKind: row.change_kind,
      ...(row.reason !== null && { reason: row.reason }),
      ...(row.result_ref !== null && { resultRef: row.result_ref }),
      archived,
      remember,
      inRecall: !archived && remember,
      needsReview: Boolean(row.needs_review),
      citations: citations.get(row.document_id) ?? [],
    };
  });
}

export function revisionIn(sql: ReadSql, ns: Namespace, id: string) {
  const row = sql.query<RevisionRow, [string]>(`${revisionsSelect} WHERE r.id = ?`).get(id);
  if (!row) throw appError("cognition.revision_not_found", { details: { revision: id } });
  return { summary: summariesIn(sql, ns, [row])[0]!, documentId: row.document_id };
}

export function historyIn(sql: ReadSql, ns: Namespace, recordId: string): RevisionSummary[] {
  const rows = sql
    .query<RevisionRow, [string]>(`${revisionsSelect} WHERE m.id = ? ORDER BY r.ordinal`)
    .all(recordId);
  return summariesIn(sql, ns, rows);
}

export function describeRevisionsIn(
  sql: ReadSql,
  ns: Namespace,
  refs: readonly RevisionRef[],
): RevisionSummary[] {
  if (!refs.length) return [];
  const rows = sql
    .query<RevisionRow, [string, string]>(
      `
    ${revisionsSelect} JOIN json_each(?) requested ON requested.value = r.id
    WHERE m.namespace_id = ? ORDER BY CAST(requested.key AS INTEGER)
  `,
    )
    .all(JSON.stringify(refs.map(({ id }) => id)), ns.ref.id);
  const summaries = summariesIn(sql, ns, rows);
  for (const [index, expected] of refs.entries()) {
    const actual = summaries[index]?.revision;
    if (!actual || !isDeepStrictEqual(actual, expected))
      throw appError("cognition.revision_not_found", {
        details: { revision: expected.identifier },
      });
  }
  return summaries;
}

export function listIn(
  sql: ReadSql,
  ns: Namespace,
  kind: RecordRef["kind"] | undefined,
  archived: boolean,
  limit: number,
  offset: number,
) {
  const rows = sql
    .query<RevisionRow, [string, number, string | null, string | null, number, number]>(
      `
    ${revisionsSelect} WHERE m.namespace_id = ? AND m.head_id = r.id
    AND m.archived = ? AND (? IS NULL OR m.kind = ?)
    ORDER BY r.recorded_seq DESC, m.identifier LIMIT ? OFFSET ?
  `,
    )
    .all(ns.ref.id, Number(archived), kind ?? null, kind ?? null, limit, offset);
  return summariesIn(sql, ns, rows);
}

export function captureIn(sql: ReadSql, ns: Namespace, includeReview: boolean): RevisionSummary[] {
  const rows = sql
    .query<RevisionRow, [string, number]>(
      `
    ${revisionsSelect} WHERE m.namespace_id = ? AND m.head_id = r.id
    AND m.archived = 0 AND m.remember = 1 AND (? OR needs_review = 0)
    ORDER BY m.identifier
  `,
    )
    .all(ns.ref.id, Number(includeReview));
  return summariesIn(sql, ns, rows);
}

export function outcomeIn(
  sql: ReadSql,
  ns: Namespace,
  row: RecordRow,
  revision: RevisionRef,
  changed: boolean,
): RecordOutcome {
  const stored = sql
    .query<{ title: string | null }, [string]>(
      `SELECT json_extract(metadata_json, '$.title') AS title FROM nous_revisions WHERE id = ?`,
    )
    .get(revision.id)!;
  const archived = Boolean(row.archived);
  const remember = Boolean(row.remember);
  return {
    ref: revision.record,
    revision,
    namespace: ns,
    title: stored.title,
    changed,
    archived,
    remember,
    inRecall: !archived && remember,
  };
}

export function metadataFor(
  input: ManuscriptMetadataInput,
  heading: string | null,
  formedAt: string,
  defaultPurpose: string | null,
  old?: ManuscriptMetadata,
): ManuscriptMetadata {
  const inherited = old ?? { purpose: defaultPurpose, author: null, viewpoint: null };
  return {
    ...manuscriptTitle(input.title, heading, old),
    purpose: input.purpose === undefined ? inherited.purpose : input.purpose,
    author: input.author === undefined ? inherited.author : input.author,
    viewpoint: input.viewpoint === undefined ? inherited.viewpoint : input.viewpoint,
    times: {
      ...old?.times,
      ...input.times,
      formed: input.times?.formed ?? old?.times.formed ?? utcPoint(formedAt),
    },
  };
}

function manuscriptTitle(
  entered: ManuscriptMetadataInput["title"],
  heading: string | null,
  old?: ManuscriptMetadata,
): Pick<ManuscriptMetadata, "title" | "titleSource"> {
  const explicit = entered === undefined && old?.titleSource === "user" ? old.title : entered;
  if (explicit === null) return { title: null, titleSource: "none" };
  if (explicit !== undefined) return { title: explicit, titleSource: "user" };
  return { title: heading, titleSource: heading ? "heading" : "none" };
}

export function sameMetadata(old: ManuscriptMetadata, next: ManuscriptMetadata): boolean {
  const { title, titleSource, purpose, author, viewpoint, times } = old;
  return isDeepStrictEqual({ title, titleSource, purpose, author, viewpoint, times }, next);
}

interface RevisionWrite {
  namespace: Namespace;
  documentId: string;
  metadata: ManuscriptMetadata;
  reason?: string | undefined;
  resultRef?: ArtifactRef | undefined;
}

type WriteTarget =
  | { from: "new"; kind: RecordRef["kind"]; remember: boolean }
  | { from: "head"; row: RecordRow; expected: RevisionRef; changeKind: "edit" | "correction" };

function revisionTargetIn(
  sql: WriteTransaction["sql"],
  ns: Namespace,
  target: WriteTarget,
  id: string,
) {
  if (target.from === "head") {
    requireHead(sql, target.row, target.expected);
    return {
      row: target.row,
      ordinal: target.expected.ordinal + 1,
      parent: target.expected.id,
      changeKind: target.changeKind,
    };
  }
  const recordId = randomUUID();
  const identifier = allocateIdentifier(target.kind === "note" ? "note" : "jrn", (candidate) =>
    Boolean(
      sql.run(
        `
      INSERT INTO nous_manuscripts (id, namespace_id, identifier, kind, remember, head_id)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (identifier) DO NOTHING
    `,
        recordId,
        ns.ref.id,
        candidate,
        target.kind,
        Number(target.remember),
        id,
      ).changes,
    ),
  );
  const row: RecordRow = {
    id: recordId,
    identifier,
    namespace_id: ns.ref.id,
    kind: target.kind,
    head_id: id,
    archived: 0n,
    remember: BigInt(target.remember),
  };
  return { row, ordinal: 1, parent: null, changeKind: "create" as const };
}

function affectedCorpus(
  sql: WriteTransaction["sql"],
  ns: Namespace,
  row: RecordRow,
  correction: string | null,
  id: string,
): boolean {
  if (correction)
    sql.run(
      "INSERT INTO nous_corrections (invalidated_revision_id, corrected_revision_id) VALUES (?, ?)",
      correction,
      id,
    );
  if (row.remember && !row.archived) return true;
  if (!correction) return false;
  return Boolean(
    sql
      .query<{ affected: bigint }, [string]>(
        `
    ${reviewedClosure} SELECT EXISTS (
      SELECT 1 FROM nous_manuscripts WHERE namespace_id = ? AND remember = 1 AND archived = 0
      AND head_id IN (SELECT revision_id FROM review)
    ) AS affected
  `,
      )
      .get(ns.ref.id)!.affected,
  );
}

/** Publish one written record within the owner's caller-supplied transaction. */
export function writeRevisionIn(
  tx: WriteTransaction,
  write: RevisionWrite,
  target: WriteTarget,
): RecordOutcome {
  const { sql } = tx;
  const id = randomUUID();
  const ns = write.namespace;
  const { row, ordinal, parent, changeKind } = revisionTargetIn(sql, ns, target, id);
  sql.run(
    `
    INSERT INTO nous_revisions (id, record_id, ordinal, parent_id, document_id, metadata_json, result_ref, change_kind, reason, recorded_seq, committed_generation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    id,
    row.id,
    ordinal,
    parent,
    write.documentId,
    JSON.stringify(write.metadata),
    write.resultRef ?? null,
    changeKind,
    write.reason ?? null,
    tx.seq,
    ns.generation,
  );
  if (target.from === "head")
    sql.run("UPDATE nous_manuscripts SET head_id = ? WHERE id = ?", id, row.id);

  const affected = affectedCorpus(sql, ns, row, changeKind === "correction" ? parent : null, id);
  const updated = affected ? advanceGeneration(tx, ns) : ns;
  if (affected)
    sql.run(
      "UPDATE nous_revisions SET committed_generation = ? WHERE id = ?",
      updated.generation,
      id,
    );
  const ref = recordRef(row, ns.ref.instanceId);
  return outcomeIn(sql, updated, row, revisionRef(ref, { id, ordinal: BigInt(ordinal) }), true);
}

export function receiptIn(
  sql: ReadSql,
  ns: Namespace,
  record: RecordRow,
  key: string,
  fingerprint: string,
): RecordOutcome | undefined {
  const row = sql
    .query<{ fingerprint: string; revision_id: string }, [string, string]>(
      `
    SELECT fingerprint, revision_id FROM nous_write_receipts WHERE record_id = ? AND request_key = ?
  `,
    )
    .get(record.id, key);
  if (!row) return;
  if (row.fingerprint !== fingerprint)
    throw appError("input.write_key_reused", { details: { key } });
  return outcomeIn(
    sql,
    ns,
    record,
    referenceRevision(sql, row.revision_id, ns.ref.instanceId),
    false,
  );
}
