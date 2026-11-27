import { appError, type CallOptions } from "@themelios/core";
import type { Execution } from "@themelios/runtime";
import type { Database, ReadSql } from "@themelios/storage";
import { assertSameInstance, newIdentifier, parsePublicRef, revisionRef } from "./identity.ts";
import { readRevision, readSources } from "./record-store.ts";

export interface FeedbackView {
  feedback: string;
  category: string;
  opinion?: string;
  target: string;
  status: "recorded" | "resolved";
  needsReview: boolean;
  correction?: string;
}

function allocate(insert: (identifier: string) => boolean): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const identifier = newIdentifier("fbk");
    if (insert(identifier)) return identifier;
  }
  throw appError("nous.identifier_exhausted", { details: { prefix: "fbk" } });
}

export class Feedback {
  constructor(
    private readonly options: {
      database: Database;
      execution: Execution;
      instanceId: string;
    },
  ) {}

  record(
    input: { target: string; category: string; opinion?: string },
    call?: CallOptions,
  ): Promise<FeedbackView> {
    return this.options.execution.run(
      "feedback.record",
      async () => {
        const located = this.locate(input.target);
        const needsReview = this.basisStale(located.revisionId);
        const identifier = this.options.database.write((tx) =>
          allocate((candidate) =>
            tx.sql.run(
              `INSERT INTO nous_feedback
               (identifier, namespace_id, category, opinion, target_json, status, needs_review, recorded_at, recorded_seq)
               VALUES (?, ?, ?, ?, ?, 'recorded', ?, ?, ?)
               ON CONFLICT(identifier) DO NOTHING`,
              candidate,
              located.namespaceId,
              input.category,
              input.opinion ?? null,
              JSON.stringify({ ref: located.ref }),
              needsReview ? 1 : 0,
              tx.recordedAt,
              tx.seq,
            ).changes === 1,
          ),
        );
        return {
          feedback: identifier,
          category: input.category,
          ...(input.opinion ? { opinion: input.opinion } : {}),
          target: located.ref,
          status: "recorded",
          needsReview,
        };
      },
      call,
    );
  }

  read(input: { target: string }, call?: CallOptions): Promise<FeedbackView> {
    return this.options.execution.run(
      "feedback.read",
      async () => this.one(input.target),
      call,
    );
  }

  list(input: { limit?: number }, call?: CallOptions): Promise<FeedbackView[]> {
    return this.options.execution.run(
      "feedback.list",
      async () => {
        const rows = this.options.database.read((tx) =>
          tx.sql
            .query<{ identifier: string }, [number]>(
              "SELECT identifier FROM nous_feedback ORDER BY id DESC LIMIT ?",
            )
            .all(input.limit ?? 100),
        );
        return rows.map((row) => this.one(row.identifier));
      },
      call,
    );
  }

  resolve(
    input: { feedback: string; revision: string },
    call?: CallOptions,
  ): Promise<FeedbackView> {
    return this.options.execution.run(
      "feedback.resolve",
      async () => {
        const correction = this.locate(input.revision);
        this.options.database.write((tx) => {
          const current = tx.sql
            .query<{ identifier: string }, [string]>(
              "SELECT identifier FROM nous_feedback WHERE identifier = ?",
            )
            .get(input.feedback);
          if (!current) {
            throw appError("nous.feedback_not_found", { details: { target: input.feedback } });
          }
          tx.sql.run(
            `UPDATE nous_feedback
             SET status = 'resolved', correction_revision_id = ?, needs_review = 0
             WHERE identifier = ?`,
            correction.revisionId,
            input.feedback,
          );
        });
        return this.one(input.feedback);
      },
      call,
    );
  }

  private one(identifier: string): FeedbackView {
    const stored = this.options.database.read((tx) => this.readRow(tx, identifier));
    const located = this.locate(stored.target);
    return {
      ...stored,
      needsReview: stored.needsReview || this.basisStale(located.revisionId),
    };
  }

  private readRow(tx: { sql: ReadSql }, identifier: string): FeedbackView {
    const row = tx.sql
      .query<
        {
          identifier: string;
          category: string;
          opinion: string | null;
          target_json: string;
          status: "recorded" | "resolved";
          needs_review: bigint;
          correction_record: string | null;
          correction_ordinal: bigint | null;
        },
        [string]
      >(
        `SELECT f.identifier, f.category, f.opinion, f.target_json, f.status, f.needs_review,
                rec.identifier AS correction_record, r.ordinal AS correction_ordinal
         FROM nous_feedback f
         LEFT JOIN nous_revisions r ON r.id = f.correction_revision_id
         LEFT JOIN nous_records rec ON rec.id = r.record_id
         WHERE f.identifier = ?`,
      )
      .get(identifier);
    if (!row) throw appError("nous.feedback_not_found", { details: { target: identifier } });
    const target = (JSON.parse(row.target_json) as { ref: string }).ref;
    return {
      feedback: row.identifier,
      category: row.category,
      ...(row.opinion ? { opinion: row.opinion } : {}),
      target,
      status: row.status,
      needsReview: Number(row.needs_review) === 1,
      ...(row.correction_record && row.correction_ordinal !== null
        ? { correction: revisionRef(row.correction_record, Number(row.correction_ordinal)) }
        : {}),
    };
  }

  private basisStale(revisionId: bigint): boolean {
    const sources = this.options.database.read((tx) => readSources(tx, revisionId));
    return sources.some((source) => {
      if (source.role !== "current_basis" || !source.targetRecord || source.targetOrdinal === null) {
        return false;
      }
      const head = this.options.database.read((tx) =>
        tx.sql
          .query<{ head_ordinal: bigint }, [string]>(
            "SELECT head_ordinal FROM nous_records WHERE identifier = ?",
          )
          .get(source.targetRecord!),
      );
      return head !== null && Number(head.head_ordinal) !== source.targetOrdinal;
    });
  }

  private locate(target: string): {
    ref: string;
    revisionId: bigint;
    namespaceId: bigint;
  } {
    const ref = parsePublicRef(target);
    assertSameInstance(ref, this.options.instanceId);
    const row = this.options.database.read((tx) => {
      const record = tx.sql
        .query<{ identifier: string; head_ordinal: bigint; namespace_id: bigint }, [string]>(
          "SELECT identifier, head_ordinal, namespace_id FROM nous_records WHERE identifier = ?",
        )
        .get(ref.identifier);
      if (!record) throw appError("nous.record_not_found", { details: { target } });
      const revision = readRevision(tx, record.identifier, ref.ordinal ?? Number(record.head_ordinal));
      return { revision, namespaceId: record.namespace_id };
    });
    return {
      ref: revisionRef(row.revision.recordIdentifier, row.revision.ordinal),
      revisionId: row.revision.revisionId,
      namespaceId: row.namespaceId,
    };
  }
}
