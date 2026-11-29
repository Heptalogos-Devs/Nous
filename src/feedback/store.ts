import { randomUUID } from "node:crypto";
import { appError, generateReadable60 } from "@themelios/core";
import type { Database, ReadSql, WriteTransaction } from "@themelios/storage";
import type { RevisionRef } from "../manuscripts/index.js";
import {
  feedbackViewSchema,
  type FeedbackResolution,
  type FeedbackTarget,
  type FeedbackView,
} from "./contracts.js";

export const feedbackSchemaSql = `
CREATE TABLE nous_feedback (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL UNIQUE,
  namespace_id TEXT NOT NULL,
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  target_artifact_ref TEXT NOT NULL REFERENCES artifacts(ref),
  category TEXT NOT NULL,
  value TEXT NOT NULL,
  comment TEXT,
  author TEXT,
  recorded_at TEXT NOT NULL,
  resolution_json TEXT CHECK (resolution_json IS NULL OR json_valid(resolution_json))
) STRICT;
CREATE INDEX nous_feedback_scope ON nous_feedback(namespace_id, recorded_at);
`;

interface FeedbackRow {
  id: string;
  identifier: string;
  namespace_id: string;
  target_json: string;
  category: string;
  value: string;
  comment: string | null;
  author: string | null;
  recorded_at: string;
  resolution_json: string | null;
}

export function createFeedbackStore({
  database,
  instanceId,
}: {
  database: Database;
  instanceId: string;
}) {
  function locate(sql: ReadSql, ref: string) {
    const row = sql
      .query<FeedbackRow, [string, string]>(
        "SELECT * FROM nous_feedback WHERE id = ? OR identifier = ?",
      )
      .get(ref, ref);
    if (!row) throw appError("feedback.not_found", { details: { ref } });
    return row;
  }
  function view(row: FeedbackRow): FeedbackView {
    return feedbackViewSchema.parse({
      ref: row.identifier,
      namespace: { id: row.namespace_id, instanceId },
      target: JSON.parse(row.target_json),
      category: row.category,
      value: row.value,
      comment: row.comment ?? undefined,
      author: row.author ?? undefined,
      recordedAt: row.recorded_at,
      resolution: row.resolution_json === null ? undefined : JSON.parse(row.resolution_json),
    });
  }
  function setResolution(tx: WriteTransaction, row: FeedbackRow, resolution: FeedbackResolution) {
    const json = JSON.stringify(resolution);
    tx.sql.run("UPDATE nous_feedback SET resolution_json = ? WHERE id = ?", json, row.id);
    return view({ ...row, resolution_json: json });
  }
  return {
    record(input: {
      namespaceId: string;
      target: FeedbackTarget;
      category: FeedbackView["category"];
      value: FeedbackView["value"];
      comment?: string | undefined;
      author?: string | undefined;
    }): FeedbackView {
      const { namespaceId, target, category, value, comment, author } = input;
      return database.write((tx) => {
        const row: FeedbackRow = {
          id: randomUUID(),
          identifier: `fbk(${generateReadable60()})`,
          namespace_id: namespaceId,
          target_json: JSON.stringify(target),
          category,
          value,
          comment: comment ?? null,
          author: author ?? null,
          recorded_at: tx.recordedAt,
          resolution_json: null,
        };
        tx.sql.run(
          "INSERT INTO nous_feedback VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
          row.id,
          row.identifier,
          row.namespace_id,
          row.target_json,
          target.kind === "revision" ? target.selection.ref : target.ref,
          row.category,
          row.value,
          row.comment,
          row.author,
          row.recorded_at,
        );
        return view(row);
      });
    },
    read(ref: string, namespaceId?: string): FeedbackView {
      return database.read(({ sql }) => {
        const row = locate(sql, ref);
        if (namespaceId !== undefined && row.namespace_id !== namespaceId)
          throw appError("cognition.namespace_mismatch");
        return view(row);
      });
    },
    list(namespaceId: string, category: FeedbackView["category"] | undefined, limit: number) {
      return database.read(({ sql }) =>
        sql
          .query<FeedbackRow, [string, string | null, string | null, number]>(
            "SELECT * FROM nous_feedback WHERE namespace_id = ? AND (? IS NULL OR category = ?) ORDER BY recorded_at DESC, id DESC LIMIT ?",
          )
          .all(namespaceId, category ?? null, category ?? null, limit)
          .map(view),
      );
    },
    resolve(
      ref: string,
      namespaceId: string | undefined,
      request: Omit<FeedbackResolution, "at" | "appliedRevision">,
    ) {
      return database.write((tx) => {
        const row = locate(tx.sql, ref);
        if (namespaceId !== undefined && row.namespace_id !== namespaceId)
          throw appError("cognition.namespace_mismatch");
        if (view(row).resolution?.action === "applied")
          throw appError("feedback.resolved", { details: { ref } });
        return setResolution(tx, row, { ...request, at: tx.recordedAt });
      });
    },
    /** Links a resolution to the exact correction within its manuscript commit. */
    applyIn(
      tx: WriteTransaction,
      input: {
        base: RevisionRef;
        applied: RevisionRef;
        references: readonly string[];
        mappings?: Readonly<Record<string, string>>;
      },
    ): void {
      for (const ref of new Set(input.references)) {
        const row = locate(tx.sql, ref);
        const { target, resolution } = view(row);
        if (target.kind !== "revision" || target.revision.record.id !== input.base.record.id) {
          throw appError("feedback.target_mismatch", { details: { ref } });
        }
        if (resolution?.action === "applied") {
          if (resolution.appliedRevision?.id === input.applied.id) continue;
          throw appError("feedback.resolved", { details: { ref } });
        }
        const note = input.mappings?.[ref]?.trim();
        if (target.revision.id !== input.base.id && !note) {
          throw appError("feedback.mapping_required", {
            details: { ref, expected: input.base.identifier },
          });
        }
        setResolution(tx, row, {
          action: "applied",
          ...(note ? { note } : {}),
          appliedRevision: input.applied,
          at: tx.recordedAt,
        });
      }
    },
  };
}
export type FeedbackStore = ReturnType<typeof createFeedbackStore>;
