import { Jieba } from "@node-rs/jieba";
import { dict } from "@node-rs/jieba/dict";
import { appError, decodeUtf8, type CallOptions } from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Database } from "@themelios/storage";
import type { RevisionView } from "../cognition/contracts.ts";
import { revisionRef } from "../cognition/identity.ts";
import { readStream } from "../cognition/text-view.ts";

let tokenizer: Jieba | undefined;

/** Search segmentation shared by indexing and queries. */
export function segment(text: string): string {
  tokenizer ??= Jieba.withDict(dict);
  return tokenizer
    .cutForSearch(text, true)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .join(" ");
}

export interface LexicalHit {
  record: string;
  ref: string;
  title?: string;
  body: string;
}

export class LexicalIndex {
  constructor(
    private readonly options: {
      database: Database;
      materials: Materials;
    },
  ) {}

  async index(revision: RevisionView): Promise<void> {
    const eligible = !revision.archived && (revision.kind === "journal" || revision.recall);
    if (!eligible) {
      this.options.database.write((tx) => {
        tx.sql.run("DELETE FROM nous_terms WHERE record_identifier = ?", revision.record);
      });
      return;
    }
    const opened = await this.options.materials.read(revision.bodyRef);
    const body = decodeUtf8(await readStream(opened.body));
    const title = segment(revision.title ?? "");
    const terms = segment(body);
    this.options.database.write((tx) => {
      tx.sql.run("DELETE FROM nous_terms WHERE record_identifier = ?", revision.record);
      tx.sql.run(
        `INSERT INTO nous_terms (namespace_id, record_identifier, revision_ordinal, title, body)
         VALUES (?, ?, ?, ?, ?)`,
        revision.namespaceId,
        revision.record,
        revision.ordinal,
        title,
        terms,
      );
    });
  }

  search(
    input: { text: string; namespace?: string; limit?: number },
    _call?: CallOptions,
  ): Promise<LexicalHit[]> {
    const tokens = segment(input.text).split(" ").filter(Boolean);
    if (!tokens.length) throw appError("nous.query_empty", { details: { text: input.text } });
    const match = tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" AND ");
    const limit = input.limit ?? 10;
    const rows = this.options.database.read((tx) => {
      const namespace = input.namespace
        ? tx.sql
            .query<{ identifier: string }, [string, string]>(
              "SELECT identifier FROM nous_namespaces WHERE name = ? OR identifier = ?",
            )
            .get(input.namespace, input.namespace)
        : tx.sql
            .query<{ identifier: string }>(
              `SELECT n.identifier FROM nous_namespace_selection s
               JOIN nous_namespaces n ON n.id = s.namespace_id WHERE s.singleton = 1`,
            )
            .get();
      if (!namespace) throw appError("nous.namespace_not_found", { details: { name: input.namespace ?? "default" } });
      return tx.sql
        .query<
          { record_identifier: string; revision_ordinal: bigint; title: string | null; body_ref: string },
          [string, string, number]
        >(
          `SELECT t.record_identifier, t.revision_ordinal, v.title, v.body_ref
           FROM nous_terms t
           JOIN nous_records r ON r.identifier = t.record_identifier
           JOIN nous_revisions v ON v.record_id = r.id AND v.ordinal = t.revision_ordinal
           WHERE t.namespace_id = ?
             AND r.head_ordinal = t.revision_ordinal
             AND r.archived = 0
             AND (r.kind = 'journal' OR r.recall = 1)
             AND nous_terms MATCH ?
           LIMIT ?`,
        )
        .all(namespace.identifier, match, limit);
    });
    return Promise.all(
      rows.map(async (row) => {
        const opened = await this.options.materials.read(row.body_ref);
        const body = decodeUtf8(await readStream(opened.body));
        const ordinal = Number(row.revision_ordinal);
        return {
          record: row.record_identifier,
          ref: revisionRef(row.record_identifier, ordinal),
          ...(row.title ? { title: row.title } : {}),
          body,
        };
      }),
    );
  }
}
