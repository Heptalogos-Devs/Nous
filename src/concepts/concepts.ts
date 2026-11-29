import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { appError } from "@themelios/core";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import type { Namespace, NamespaceSelector } from "../manuscripts/index.js";
import {
  allocateIdentifier,
  namespaceIn,
  request,
  splitTarget,
} from "../manuscripts/identities.js";
import {
  conceptRequests,
  type ConceptRef,
  type ConceptRequest,
  type ConceptRevisionRef,
  type ConceptRevisionView,
  type ConceptTarget,
} from "./contracts.js";

type Meaning = Pick<ConceptRevisionView, "label" | "description"> & {
  aliases?: string[] | undefined;
};
interface ConceptRow {
  concept_id: string;
  identifier: string;
  namespace_id: string;
  head_id: string;
  head_ordinal: bigint;
  meaning_id: string;
  ordinal: bigint;
  label: string;
  description: string;
  aliases_json: string;
  recorded_at: string;
}

const select = `
  SELECT c.id AS concept_id, c.identifier, c.namespace_id, c.head_id, h.ordinal AS head_ordinal,
    m.id AS meaning_id, m.ordinal, m.label, m.description, m.aliases_json, t.recorded_at
  FROM nous_concepts c JOIN nous_concept_revisions m ON m.concept_id = c.id
  JOIN nous_concept_revisions h ON h.id = c.head_id JOIN commits t ON t.seq = m.recorded_seq
`;

function conceptRef(row: ConceptRow, instanceId: string): ConceptRef {
  return {
    id: row.concept_id,
    namespaceId: row.namespace_id,
    instanceId,
    identifier: row.identifier,
  };
}

function revisionRef(concept: ConceptRef, id: string, ordering: bigint): ConceptRevisionRef {
  return {
    concept,
    id,
    ordinal: Number(ordering),
    identifier: `${concept.identifier}@${ordering}`,
  };
}

function view(row: ConceptRow, instanceId: string): ConceptRevisionView {
  const ref = conceptRef(row, instanceId);
  return {
    ref: revisionRef(ref, row.meaning_id, row.ordinal),
    currentRevision: revisionRef(ref, row.head_id, row.head_ordinal),
    label: row.label,
    description: row.description,
    aliases: JSON.parse(row.aliases_json) as string[],
    recordedAt: row.recorded_at,
  };
}

export function meaningsIn(
  sql: ReadSql,
  ns: Namespace,
  ids: readonly string[],
): Map<string, ConceptRevisionView> {
  if (!ids.length) return new Map();
  const rows = sql
    .query<ConceptRow, [string, string]>(
      `
    ${select} JOIN json_each(?) selected ON selected.value = m.id WHERE c.namespace_id = ?
  `,
    )
    .all(JSON.stringify([...new Set(ids)]), ns.ref.id);
  return new Map(rows.map((row) => [row.meaning_id, view(row, ns.ref.instanceId)]));
}

function conceptIn(
  sql: ReadSql,
  instanceId: string,
  target: ConceptTarget,
  selector?: NamespaceSelector,
) {
  const exact = typeof target !== "string" && "concept" in target ? target : undefined;
  const typed =
    typeof target === "string" ? undefined : "concept" in target ? target.concept : target;
  const address =
    typeof target === "string" ? splitTarget(target) : { key: typed!.id, ordinal: exact?.ordinal };
  const ns = namespaceIn(sql, instanceId, selector, typed);
  const row = sql
    .query<ConceptRow, [string, string, string, number | null, number | null]>(
      `
    ${select} WHERE c.namespace_id = ? AND (c.id = ? OR c.identifier = ?)
    AND ((? IS NULL AND m.id = c.head_id) OR m.ordinal = ?)
  `,
    )
    .get(ns.ref.id, address.key, address.key, address.ordinal ?? null, address.ordinal ?? null);
  const found = row && view(row, instanceId);
  if (
    !found ||
    (typed && !isDeepStrictEqual(found.ref.concept, typed)) ||
    (exact && !isDeepStrictEqual(exact, found.ref))
  )
    throw appError("cognition.concept_not_found", {
      details: { target: typeof target === "string" ? target : target.identifier },
    });
  return { namespace: ns, concept: found, exact: address.ordinal !== undefined };
}

export function exactConceptIn(
  sql: ReadSql,
  ns: Namespace,
  target: string | ConceptRevisionRef,
): ConceptRevisionView {
  const result = conceptIn(sql, ns.ref.instanceId, target, ns.ref);
  if (!result.exact)
    throw appError("input.expected_required", {
      details: { target: result.concept.ref.concept.identifier },
    });
  return result.concept;
}

function insertMeaning(
  tx: WriteTransaction,
  id: string,
  target: string,
  ordinal: number,
  meaning: Meaning,
): void {
  tx.sql.run(
    `
    INSERT INTO nous_concept_revisions (id, concept_id, ordinal, label, description, aliases_json, recorded_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `,
    id,
    target,
    ordinal,
    meaning.label,
    meaning.description,
    JSON.stringify([...new Set(meaning.aliases)]),
    tx.seq,
  );
}

/** Create a new stable concept; the label is an editable meaning. */
export function createConceptIn(
  tx: WriteTransaction,
  ns: Namespace,
  meaning: Meaning,
): ConceptRevisionView {
  const id = randomUUID();
  const revisionId = randomUUID();
  const identifier = allocateIdentifier("con", (candidate) =>
    Boolean(
      tx.sql.run(
        `
    INSERT INTO nous_concepts (id, namespace_id, identifier, head_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (identifier) DO NOTHING
  `,
        id,
        ns.ref.id,
        candidate,
        revisionId,
      ).changes,
    ),
  );
  insertMeaning(tx, revisionId, id, 1, meaning);
  return conceptIn(tx.sql, ns.ref.instanceId, identifier, ns.ref).concept;
}

function listed(sql: ReadSql, ns: Namespace, limit: number): ConceptRevisionView[] {
  return sql
    .query<ConceptRow, [string, number]>(
      `
    ${select} WHERE c.namespace_id = ? AND m.id = c.head_id ORDER BY m.label, c.identifier LIMIT ?
  `,
    )
    .all(ns.ref.id, limit)
    .map((row) => view(row, ns.ref.instanceId));
}

export function conceptOperations(database: Database, instanceId: string) {
  return {
    create(raw: ConceptRequest<"create">) {
      const input = request(conceptRequests.create, raw);
      return database.write((tx) =>
        createConceptIn(tx, namespaceIn(tx.sql, instanceId, input.namespace), input),
      );
    },
    read(raw: ConceptRequest<"read">) {
      const input = request(conceptRequests.read, raw);
      return database.read(
        ({ sql }) => conceptIn(sql, instanceId, input.target, input.namespace).concept,
      );
    },
    list(raw: ConceptRequest<"list"> = {}) {
      const input = request(conceptRequests.list, raw);
      return database.read(({ sql }) =>
        listed(sql, namespaceIn(sql, instanceId, input.namespace), input.limit ?? -1),
      );
    },
    find(raw: ConceptRequest<"find">) {
      const input = request(conceptRequests.find, raw);
      const term = input.text.normalize("NFKC").toLowerCase();
      return database
        .read(({ sql }) => listed(sql, namespaceIn(sql, instanceId, input.namespace), -1))
        .filter(({ label, aliases }) =>
          [label, ...aliases].some((phrase) =>
            phrase.normalize("NFKC").toLowerCase().includes(term),
          ),
        )
        .slice(0, input.limit ?? 20);
    },
    revise(raw: ConceptRequest<"revise">) {
      const input = request(conceptRequests.revise, raw);
      return database.write((tx) => {
        const { concept, namespace, exact } = conceptIn(
          tx.sql,
          instanceId,
          input.target,
          input.namespace,
        );
        const expected = input.expected;
        const base =
          expected === undefined
            ? exact
              ? concept
              : undefined
            : exactConceptIn(
                tx.sql,
                namespace,
                typeof expected === "number"
                  ? `${concept.ref.concept.identifier}@${expected}`
                  : expected,
              );
        if (!base)
          throw appError("input.expected_required", {
            details: { target: concept.ref.concept.identifier },
          });
        if (
          base.ref.concept.id !== concept.ref.concept.id ||
          (exact && base.ref.id !== concept.ref.id)
        )
          throw appError("cognition.target_mismatch", {
            details: { target: concept.ref.identifier, expected: base.ref.identifier },
          });
        if (base.ref.id !== concept.currentRevision.id)
          throw appError("cognition.revision_conflict", {
            details: { current: concept.currentRevision, expected: base.ref },
          });
        const aliases = [...new Set(input.aliases ?? concept.aliases)];
        if (
          concept.label === input.label &&
          concept.description === input.description &&
          isDeepStrictEqual(aliases, concept.aliases)
        )
          return concept;
        const revisionId = randomUUID();
        insertMeaning(tx, revisionId, concept.ref.concept.id, concept.ref.ordinal + 1, {
          ...input,
          aliases,
        });
        tx.sql.run(
          "UPDATE nous_concepts SET head_id = ? WHERE id = ?",
          revisionId,
          concept.ref.concept.id,
        );
        return conceptIn(tx.sql, instanceId, concept.ref.concept, namespace.ref).concept;
      });
    },
  };
}
