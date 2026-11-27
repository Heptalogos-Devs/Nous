import { appError, type CallOptions, type Range } from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Execution } from "@themelios/runtime";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import { newIdentifier, parsePublicRef, revisionRef, assertSameInstance } from "./identity.ts";
import {
  bump,
  member,
  readRevision,
  selectedNamespace,
  findNamespace,
  type NamespaceRow,
} from "./record-store.ts";
import { assertTextRange, readStream } from "./text-view.ts";

export interface ConceptView {
  concept: string;
  sense: string;
  ordinal: number;
  statement: string;
  namespace: string;
}

export interface AnnotationView {
  annotation: string;
  concept: string;
  sense: string;
  senseOrdinal: number;
  record: string;
  revision: string;
  range: Range;
  active: boolean;
}

function allocate(prefix: string, insert: (identifier: string) => boolean): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const identifier = newIdentifier(prefix);
    if (insert(identifier)) return identifier;
  }
  throw appError("nous.identifier_exhausted", { details: { prefix } });
}

export class Concepts {
  constructor(
    private readonly options: {
      database: Database;
      materials: Materials;
      execution: Execution;
      instanceId: string;
    },
  ) {}

  create(input: { namespace?: string; statement: string }, call?: CallOptions): Promise<ConceptView> {
    return this.options.execution.run(
      "concept.create",
      async () => {
        const namespace = this.namespace(input.namespace);
        return this.options.database.write((tx) => {
          const concept = allocate("con", (candidate) =>
            tx.sql.run(
              `INSERT INTO nous_concepts (identifier, namespace_id, head_ordinal, created_seq)
               VALUES (?, ?, NULL, ?) ON CONFLICT(identifier) DO NOTHING`,
              candidate,
              namespace.id,
              tx.seq,
            ).changes === 1,
          );
          const conceptId = tx.sql
            .query<{ id: bigint }, [string]>("SELECT id FROM nous_concepts WHERE identifier = ?")
            .get(concept)!.id;
          const sense = this.insertSense(tx, conceptId, 1, input.statement);
          tx.sql.run("UPDATE nous_concepts SET head_ordinal = 1 WHERE id = ?", conceptId);
          return {
            concept,
            sense,
            ordinal: 1,
            statement: input.statement,
            namespace: namespace.name,
          };
        });
      },
      call,
    );
  }

  revise(
    input: { target: string; statement: string; namespace?: string },
    call?: CallOptions,
  ): Promise<ConceptView> {
    return this.options.execution.run(
      "concept.revise",
      async () => {
        const namespace = this.namespace(input.namespace);
        return this.options.database.write((tx) => {
          const concept = this.conceptRow(tx, input.target, namespace.id);
          const ordinal = Number(concept.head_ordinal ?? 0) + 1;
          const sense = this.insertSense(tx, concept.id, ordinal, input.statement);
          tx.sql.run(
            "UPDATE nous_concepts SET head_ordinal = ? WHERE id = ?",
            ordinal,
            concept.id,
          );
          return {
            concept: concept.identifier,
            sense,
            ordinal,
            statement: input.statement,
            namespace: namespace.name,
          };
        });
      },
      call,
    );
  }

  read(input: { target: string; namespace?: string }, call?: CallOptions): Promise<ConceptView> {
    return this.options.execution.run(
      "concept.read",
      async () => {
        const namespace = this.namespace(input.namespace);
        return this.options.database.read((tx) => {
          const concept = this.conceptRow(tx, input.target, namespace.id);
          const sense = tx.sql
            .query<{ identifier: string; ordinal: bigint; statement: string }, [bigint, bigint]>(
              `SELECT identifier, ordinal, statement FROM nous_concept_senses
               WHERE concept_id = ? AND ordinal = ?`,
            )
            .get(concept.id, concept.head_ordinal ?? 0n);
          if (!sense) throw appError("nous.concept_not_found", { details: { target: input.target } });
          return {
            concept: concept.identifier,
            sense: sense.identifier,
            ordinal: Number(sense.ordinal),
            statement: sense.statement,
            namespace: namespace.name,
          };
        });
      },
      call,
    );
  }

  annotate(
    input: { target: string; range: Range; concept: string; sense?: number; namespace?: string },
    call?: CallOptions,
  ): Promise<AnnotationView> {
    return this.options.execution.run(
      "annotation.adopt",
      async (signal) => {
        const ref = parsePublicRef(input.target);
        assertSameInstance(ref, this.options.instanceId);
        const namespace = this.namespace(input.namespace ?? ref.namespace);
        const record = this.options.database.read((tx) =>
          tx.sql
            .query<{ id: bigint; identifier: string; head_ordinal: bigint; kind: "note" | "journal"; recall: bigint; archived: bigint }, [string, bigint]>(
              `SELECT id, identifier, head_ordinal, kind, recall, archived FROM nous_records
               WHERE identifier = ? AND namespace_id = ?`,
            )
            .get(ref.identifier, namespace.id),
        );
        if (!record) throw appError("nous.record_not_found", { details: { target: input.target } });
        const ordinal = ref.ordinal ?? Number(record.head_ordinal);
        const revision = this.options.database.read((tx) => readRevision(tx, record.identifier, ordinal));
        if (input.range.kind === "text") {
          const opened = await this.options.materials.read(revision.bodyRef, { signal });
          assertTextRange(await readStream(opened.body, signal), input.range);
        }
        return this.options.database.write((tx) => {
          const concept = this.conceptRow(tx, input.concept, namespace.id);
          const senseOrdinal = input.sense ?? Number(concept.head_ordinal ?? 0);
          const sense = tx.sql
            .query<{ id: bigint; identifier: string }, [bigint, number]>(
              "SELECT id, identifier FROM nous_concept_senses WHERE concept_id = ? AND ordinal = ?",
            )
            .get(concept.id, senseOrdinal);
          if (!sense) throw appError("nous.concept_not_found", { details: { concept: input.concept, sense: senseOrdinal } });
          const proposal = allocate("prp", (candidate) =>
            tx.sql.run(
              `INSERT INTO nous_annotation_proposals
               (identifier, namespace_id, record_identifier, revision_ordinal, range_json, concept_identifier, sense_ordinal, status, recorded_seq)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'adopted', ?) ON CONFLICT(identifier) DO NOTHING`,
              candidate,
              namespace.id,
              record.identifier,
              ordinal,
              JSON.stringify(input.range),
              concept.identifier,
              senseOrdinal,
              tx.seq,
            ).changes === 1,
          );
          const proposalId = tx.sql
            .query<{ id: bigint }, [string]>("SELECT id FROM nous_annotation_proposals WHERE identifier = ?")
            .get(proposal)!.id;
          const annotation = allocate("ann", (candidate) =>
            tx.sql.run(
              `INSERT INTO nous_annotations
               (identifier, proposal_id, record_id, revision_id, concept_id, sense_id, range_json, active, recorded_seq)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(identifier) DO NOTHING`,
              candidate,
              proposalId,
              record.id,
              revision.revisionId,
              concept.id,
              sense.id,
              JSON.stringify(input.range),
              tx.seq,
            ).changes === 1,
          );
          if (member(record.kind, Number(record.recall), Number(record.archived))) {
            bump(tx, namespace.id);
          }
          return {
            annotation,
            concept: concept.identifier,
            sense: sense.identifier,
            senseOrdinal,
            record: record.identifier,
            revision: revisionRef(record.identifier, ordinal),
            range: input.range,
            active: true,
          };
        });
      },
      call,
    );
  }

  readAnnotations(input: { target: string }, call?: CallOptions): Promise<AnnotationView[]> {
    return this.options.execution.run(
      "annotation.read",
      async () => {
        const ref = parsePublicRef(input.target);
        assertSameInstance(ref, this.options.instanceId);
        const revision = this.options.database.read((tx) => {
          const record = tx.sql
            .query<{ identifier: string; head_ordinal: bigint }, [string]>(
              "SELECT identifier, head_ordinal FROM nous_records WHERE identifier = ?",
            )
            .get(ref.identifier);
          if (!record) throw appError("nous.record_not_found", { details: { target: input.target } });
          return readRevision(tx, record.identifier, ref.ordinal ?? Number(record.head_ordinal));
        });
        return this.options.database.read((tx) =>
          tx.sql
            .query<
              {
                identifier: string;
                concept: string;
                sense: string;
                sense_ordinal: bigint;
                range_json: string;
                active: bigint;
              },
              [bigint]
            >(
              `SELECT a.identifier, c.identifier AS concept, s.identifier AS sense, s.ordinal AS sense_ordinal,
                      a.range_json, a.active
               FROM nous_annotations a
               JOIN nous_concepts c ON c.id = a.concept_id
               JOIN nous_concept_senses s ON s.id = a.sense_id
               WHERE a.revision_id = ? ORDER BY a.id`,
            )
            .all(revision.revisionId)
            .map((row) => ({
              annotation: row.identifier,
              concept: row.concept,
              sense: row.sense,
              senseOrdinal: Number(row.sense_ordinal),
              record: revision.recordIdentifier,
              revision: revisionRef(revision.recordIdentifier, revision.ordinal),
              range: JSON.parse(row.range_json) as Range,
              active: Number(row.active) === 1,
            })),
        );
      },
      call,
    );
  }

  private insertSense(tx: WriteTransaction, conceptId: bigint, ordinal: number, statement: string): string {
    return allocate("sns", (candidate) =>
      tx.sql.run(
        `INSERT INTO nous_concept_senses
         (identifier, concept_id, ordinal, statement, recorded_at, recorded_seq)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(identifier) DO NOTHING`,
        candidate,
        conceptId,
        ordinal,
        statement,
        tx.recordedAt,
        tx.seq,
      ).changes === 1,
    );
  }

  private namespace(token?: string): NamespaceRow {
    return this.options.database.read((tx) => {
      if (!token) return selectedNamespace(tx);
      const row = findNamespace(tx, token, token.includes("("));
      if (!row) throw appError("nous.namespace_not_found", { details: { name: token } });
      return row;
    });
  }

  private conceptRow(tx: { sql: ReadSql }, target: string, namespaceId: bigint) {
    const row = tx.sql
      .query<{ id: bigint; identifier: string; head_ordinal: bigint | null }, [string, bigint]>(
        "SELECT id, identifier, head_ordinal FROM nous_concepts WHERE identifier = ? AND namespace_id = ?",
      )
      .get(target, namespaceId);
    if (!row) throw appError("nous.concept_not_found", { details: { target } });
    return row;
  }
}
