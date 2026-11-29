import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { appError, throwIfAborted, type CallOptions } from "@themelios/core";
import type { ReadSql, WriteTransaction } from "@themelios/storage";
import type { Namespace, NamespaceSelector, RevisionRef } from "../manuscripts/index.js";
import {
  advanceGeneration,
  allocateIdentifier,
  namespaceIn,
  recordTargetIn,
  referenceRevision,
  request,
  requireHead,
} from "../manuscripts/identities.js";
import { describeRevisionsIn, revisionIn } from "../manuscripts/record-store.js";
import { createConceptIn, exactConceptIn, meaningsIn } from "./concepts.js";
import {
  annotationOccurrenceSchema,
  annotationPathSchema,
  annotationRequests,
  type AnnotationCommit,
  type AnnotationProposalView,
  type AnnotationRef,
  type AnnotationRequest,
  type AnnotationView,
  type ConceptRevisionView,
} from "./contracts.js";
import {
  currentBlocks,
  preparePositions,
  proposalOperations,
  type AnnotationDependencies,
} from "./proposals.js";

interface AnnotationRow {
  id: string;
  identifier: string;
  revision_id: string;
  namespace_id: string;
  body_ref: string;
  result_ref: string;
  parser_profile: string;
  occurrences_json: string;
  paths_json: string;
  recorded_at: string;
  active: bigint;
}

const select = `
  SELECT a.*, m.namespace_id, t.recorded_at, (head.annotation_id IS a.id) AS active
  FROM nous_annotations a JOIN commits t ON t.seq = a.recorded_seq
  JOIN nous_revisions r ON r.id = a.revision_id
  JOIN nous_manuscripts m ON m.id = r.record_id
  LEFT JOIN nous_annotation_heads head ON head.revision_id = a.revision_id
`;

function refOf(row: AnnotationRow, ns: Namespace): AnnotationRef {
  return {
    instanceId: ns.ref.instanceId,
    namespaceId: ns.ref.id,
    id: row.id,
    identifier: row.identifier,
  };
}

function viewsIn(
  sql: ReadSql,
  ns: Namespace,
  rows: readonly AnnotationRow[],
  known: readonly RevisionRef[] = [],
): AnnotationView[] {
  if (!rows.length) return [];
  const flatBindings = sql
    .query<{ annotation_id: string; local_key: string; meaning_id: string }, [string]>(
      `
    SELECT b.* FROM nous_annotation_bindings b JOIN json_each(?) requested ON requested.value = b.annotation_id ORDER BY b.local_key
  `,
    )
    .all(JSON.stringify(rows.map(({ id }) => id)));
  const meanings = meaningsIn(
    sql,
    ns,
    flatBindings.map(({ meaning_id }) => meaning_id),
  );
  const grouped = new Map<string, [string, ConceptRevisionView][]>();
  for (const row of flatBindings) {
    let values = grouped.get(row.annotation_id);
    if (!values) grouped.set(row.annotation_id, (values = []));
    values.push([row.local_key, meanings.get(row.meaning_id)!]);
  }
  const exact = new Map(known.map((ref) => [ref.id, ref]));
  return rows.map((row) => ({
    ref: refOf(row, ns),
    revision:
      exact.get(row.revision_id) ?? referenceRevision(sql, row.revision_id, ns.ref.instanceId),
    bodyRef: row.body_ref,
    resultRef: row.result_ref,
    parserProfile: row.parser_profile,
    recordedAt: row.recorded_at,
    active: Boolean(row.active),
    bindings: Object.fromEntries(grouped.get(row.id) ?? []),
    occurrences: (JSON.parse(row.occurrences_json) as unknown[]).map((item) =>
      annotationOccurrenceSchema.parse(item),
    ),
    paths: (JSON.parse(row.paths_json) as unknown[]).map((item) =>
      annotationPathSchema.parse(item),
    ),
  }));
}

function annotationIn(
  sql: ReadSql,
  instanceId: string,
  target: AnnotationRef | string,
  selector?: NamespaceSelector,
): AnnotationView {
  const ns = namespaceIn(
    sql,
    instanceId,
    selector,
    typeof target !== "string" ? target : undefined,
  );
  const key = typeof target === "string" ? target : target.id;
  const row = sql
    .query<AnnotationRow, [string, string, string]>(
      `${select} WHERE m.namespace_id = ? AND (a.id = ? OR a.identifier = ?)`,
    )
    .get(ns.ref.id, key, key);
  if (!row || (typeof target !== "string" && !isDeepStrictEqual(target, refOf(row, ns))))
    throw appError("cognition.annotation_not_found", { details: { target: key } });
  return viewsIn(sql, ns, [row])[0]!;
}

type BindingPlan = [string, ConceptRevisionView | null][];

function planBindings(
  sql: ReadSql,
  ns: Namespace,
  proposal: AnnotationProposalView,
  override: AnnotationRequest<"adopt">["bindings"],
): BindingPlan {
  for (const key of Object.keys(override ?? {})) {
    if (!proposal.proposal.concepts.some((concept) => concept.key === key))
      throw appError("cognition.annotation_unknown_key", { details: { key, kind: "binding" } });
  }
  return proposal.proposal.concepts.map(({ key, reuseKey }) => {
    const supplied = override && Object.hasOwn(override, key) ? override[key] : undefined;
    const selected = supplied === undefined && reuseKey ? proposal.candidates[reuseKey] : supplied;
    return [key, selected ? exactConceptIn(sql, ns, selected) : null];
  });
}

function findOrCreate(
  tx: WriteTransaction,
  ns: Namespace,
  proposal: AnnotationProposalView,
  bindings: BindingPlan,
  positions: ReturnType<typeof preparePositions>,
): string {
  const refs = bindings.map(([key, selected]) => [key, selected?.ref.id ?? null]);
  const key = createHash("sha256")
    .update(
      JSON.stringify([proposal.revision.id, proposal.resultRef, proposal.parserProfile, refs]),
    )
    .digest("hex");
  const old = tx.sql
    .query<{ id: string }, [string]>("SELECT id FROM nous_annotations WHERE adoption_key = ?")
    .get(key);
  if (old) return old.id;
  const id = randomUUID();
  allocateIdentifier("ann", (identifier) =>
    Boolean(
      tx.sql.run(
        `
    INSERT INTO nous_annotations (id, identifier, revision_id, body_ref, result_ref, parser_profile, adoption_key, occurrences_json, paths_json, recorded_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (identifier) DO NOTHING
  `,
        id,
        identifier,
        proposal.revision.id,
        proposal.bodyRef,
        proposal.resultRef,
        proposal.parserProfile,
        key,
        JSON.stringify(positions.occurrences),
        JSON.stringify(positions.paths),
        tx.seq,
      ).changes,
    ),
  );
  const bind = tx.sql.prepare(
    "INSERT INTO nous_annotation_bindings (annotation_id, local_key, meaning_id) VALUES (?, ?, ?)",
  );
  for (const [index, [localKey, chosen]] of bindings.entries()) {
    const meaning = chosen ?? createConceptIn(tx, ns, proposal.proposal.concepts[index]!);
    bind.run(id, localKey, meaning.ref.id);
  }
  return id;
}

function annotationTargetIn(
  tx: WriteTransaction,
  instanceId: string,
  input: AnnotationRequest<"adopt">,
  proposal: AnnotationProposalView,
) {
  const { exact, row, ref, namespace } = recordTargetIn(
    tx.sql,
    instanceId,
    input.target,
    input.namespace,
  );
  if (!exact) throw appError("input.expected_required", { details: { target: ref.identifier } });
  if (!isDeepStrictEqual(exact, proposal.revision)) {
    throw appError("cognition.annotation_target_mismatch", {
      details: { result: proposal.resultRef, expected: proposal.revision, actual: exact },
    });
  }
  if (!input.historical) requireHead(tx.sql, row, exact);
  const summary = revisionIn(tx.sql, namespace, exact.id).summary;
  if (summary.bodyRef !== proposal.bodyRef) {
    throw appError("cognition.annotation_target_mismatch", {
      details: { result: proposal.resultRef, actual: exact },
    });
  }
  return {
    revision: exact,
    namespace,
    affectsRecall: exact.id === row.head_id && summary.inRecall,
  };
}

function activateAnnotationIn(
  tx: WriteTransaction,
  ns: Namespace,
  revision: string,
  id: string,
  expected: AnnotationRequest<"adopt">["expectedActive"],
): boolean {
  const active = tx.sql
    .query<{ id: string; identifier: string }, [string]>(
      `
    SELECT a.id, a.identifier FROM nous_annotation_heads h
    JOIN nous_annotations a ON a.id = h.annotation_id WHERE h.revision_id = ?
  `,
    )
    .get(revision);
  const expectedId =
    expected == null ? expected : annotationIn(tx.sql, ns.ref.instanceId, expected, ns.ref).ref.id;
  const activeId = active?.id;
  const mismatch =
    expectedId === undefined
      ? activeId !== undefined && activeId !== id
      : (activeId ?? null) !== expectedId;
  if (mismatch)
    throw appError("cognition.annotation_conflict", {
      details: { current: active?.identifier ?? null },
    });
  if (activeId === id) return false;
  tx.sql.run(
    `INSERT INTO nous_annotation_heads (revision_id, annotation_id) VALUES (?, ?)
    ON CONFLICT (revision_id) DO UPDATE SET annotation_id = excluded.annotation_id`,
    revision,
    id,
  );
  return true;
}

/** Adopts a frozen proposal, including newly introduced meanings, in one transaction. */
export function annotationOperations(dependencies: AnnotationDependencies) {
  const { database, instanceId, materials } = dependencies;
  const proposals = proposalOperations(dependencies);
  return {
    ...proposals,
    async adopt(raw: AnnotationRequest<"adopt">, call?: CallOptions): Promise<AnnotationCommit> {
      const input = request(annotationRequests.adopt, raw);
      const proposal = await proposals.readProposal({ result: input.result }, call);
      const positions = preparePositions(proposal.proposal, proposal);
      const formed = await currentBlocks(materials, proposal.bodyRef, call);
      if (
        formed.parserProfile !== proposal.parserProfile ||
        !isDeepStrictEqual(formed.blocks, proposal.blocks)
      )
        throw appError("cognition.annotation_block_mismatch", {
          details: { result: proposal.resultRef },
        });
      throwIfAborted(call?.signal);
      return database.write((tx) => {
        const {
          revision,
          namespace: ns,
          affectsRecall,
        } = annotationTargetIn(tx, instanceId, input, proposal);
        const bindings = planBindings(tx.sql, ns, proposal, input.bindings);
        const id = findOrCreate(tx, ns, proposal, bindings, positions);
        const changed =
          input.activate !== false &&
          activateAnnotationIn(tx, ns, revision.id, id, input.expectedActive);
        const namespace = changed && affectsRecall ? advanceGeneration(tx, ns) : ns;
        return { annotation: annotationIn(tx.sql, instanceId, id, ns.ref), namespace, changed };
      });
    },
    read(raw: AnnotationRequest<"read">): AnnotationView {
      const { target, namespace } = request(annotationRequests.read, raw);
      return database.read(({ sql }) => annotationIn(sql, instanceId, target, namespace));
    },
    capture(raw: AnnotationRequest<"capture">) {
      const {
        namespace: selector,
        revisions,
        expectedGeneration,
      } = request(annotationRequests.capture, raw);
      return database.read(({ sql }) => {
        const namespace = namespaceIn(sql, instanceId, selector);
        if (expectedGeneration !== undefined && namespace.generation !== expectedGeneration)
          throw appError("cognition.corpus_superseded", {
            details: { expectedGeneration, generation: namespace.generation },
            retryable: true,
          });
        describeRevisionsIn(sql, namespace, revisions);
        const rows = sql
          .query<AnnotationRow, [string, string]>(
            `
          ${select} JOIN json_each(?) requested ON requested.value = a.revision_id
          WHERE m.namespace_id = ? AND head.annotation_id = a.id ORDER BY CAST(requested.key AS INTEGER)
        `,
          )
          .all(JSON.stringify(revisions.map(({ id }) => id)), namespace.ref.id);
        return { namespace, annotations: viewsIn(sql, namespace, rows, revisions) };
      });
    },
  };
}
