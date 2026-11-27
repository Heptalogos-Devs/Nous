import { appError, decodeUtf8, type CallOptions } from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Database } from "@themelios/storage";
import { revisionRef } from "../cognition/identity.ts";
import { readStream } from "../cognition/text-view.ts";
import { rankCosine } from "./nexus.ts";
import { VectorStore } from "./vectors.ts";

export interface SemanticHit {
  record: string;
  ref: string;
  value: number;
  body: string;
  title?: string;
}

interface StoredDocument {
  record: string;
  ordinal: number;
  title: string | null;
  bodyRef: string;
  vector: Float32Array;
}

export class SemanticIndex {
  readonly vectors: VectorStore;

  constructor(
    private readonly options: {
      database: Database;
      materials: Materials;
    },
  ) {
    this.vectors = new VectorStore(options);
  }

  async search(
    input: { space: string; vector: Float32Array; namespace?: string; limit?: number },
    call?: CallOptions,
  ): Promise<SemanticHit[]> {
    assertVector(input.vector);
    const namespace = this.namespaceIdentifier(input.namespace);
    const dimensions = this.dimensions(input.space, namespace);
    if (dimensions.length === 0) return [];
    if (!dimensions.includes(input.vector.length)) {
      throw appError("nous.vector_invalid", {
        details: { space: input.space, dimension: input.vector.length, found: dimensions },
      });
    }
    const stored = await this.currentDocuments(input.space, namespace, input.vector.length, call);
    if (stored.length === 0) return [];
    const ranked = await rankCosine({
      concepts: [{ id: 1n, vector: input.vector, label: "query" }],
      sources: [{ id: 1n, origin: "independent", paths: [[1n]] }],
      candidates: stored.map((row, index) => ({
        id: BigInt(index + 1),
        documentId: BigInt(index + 1),
        vector: row.vector,
      })),
      query: input.vector,
      ...(call?.signal ? { signal: call.signal } : {}),
    });
    const limit = input.limit ?? 10;
    const hits: SemanticHit[] = [];
    for (const row of ranked.slice(0, limit)) {
      const source = stored[Number(row.id) - 1];
      if (!source) continue;
      const opened = await this.options.materials.read(source.bodyRef, call);
      hits.push({
        record: source.record,
        ref: revisionRef(source.record, source.ordinal),
        value: row.value,
        ...(source.title ? { title: source.title } : {}),
        body: decodeUtf8(await readStream(opened.body, call?.signal)),
      });
    }
    return hits;
  }

  private namespaceIdentifier(name: string | undefined): string {
    const row = this.options.database.read((tx) =>
      name
        ? tx.sql
            .query<{ identifier: string }, [string, string]>(
              "SELECT identifier FROM nous_namespaces WHERE name = ? OR identifier = ?",
            )
            .get(name, name)
        : tx.sql
            .query<{ identifier: string }>(
              `SELECT n.identifier FROM nous_namespace_selection s
               JOIN nous_namespaces n ON n.id = s.namespace_id WHERE s.singleton = 1`,
            )
            .get(),
    );
    if (!row) throw appError("nous.namespace_not_found", { details: { name: name ?? "default" } });
    return row.identifier;
  }

  private dimensions(space: string, namespace: string): number[] {
    const rows = this.options.database.read((tx) =>
      tx.sql
        .query<{ dimension: bigint }, [string, string]>(
          `SELECT DISTINCT e.dimension
           FROM nous_embeddings e
           JOIN nous_revisions v ON v.identifier = e.input_key
           JOIN nous_records r ON r.id = v.record_id AND r.head_ordinal = v.ordinal
           JOIN nous_namespaces n ON n.id = r.namespace_id
           WHERE e.space_key = ? AND e.purpose = 'document' AND n.identifier = ?
             AND r.archived = 0 AND (r.kind = 'journal' OR r.recall = 1)`,
        )
        .all(space, namespace),
    );
    return rows.map((row) => Number(row.dimension));
  }

  private async currentDocuments(
    space: string,
    namespace: string,
    dimension: number,
    call?: CallOptions,
  ): Promise<StoredDocument[]> {
    const rows = this.options.database.read((tx) =>
      tx.sql
        .query<
          {
            vector_blob: string;
            dimension: bigint;
            artifact: string;
            record: string;
            ordinal: bigint;
            title: string | null;
            body_ref: string;
          },
          [string, string, number]
        >(
          `SELECT e.vector_blob, e.dimension, a.ref AS artifact, r.identifier AS record,
                  v.ordinal AS ordinal, v.title AS title, v.body_ref
           FROM nous_embeddings e
           JOIN artifacts a ON a.ref = (
             SELECT ref FROM artifacts WHERE blob_ref = e.vector_blob ORDER BY ref LIMIT 1
           )
           JOIN nous_revisions v ON v.identifier = e.input_key
           JOIN nous_records r ON r.id = v.record_id AND r.head_ordinal = v.ordinal
           JOIN nous_namespaces n ON n.id = r.namespace_id
           WHERE e.space_key = ? AND e.purpose = 'document' AND n.identifier = ? AND e.dimension = ?
             AND r.archived = 0 AND (r.kind = 'journal' OR r.recall = 1)`,
        )
        .all(space, namespace, dimension),
    );
    return Promise.all(
      rows.map(async (row) => ({
        record: row.record,
        ordinal: Number(row.ordinal),
        title: row.title,
        bodyRef: row.body_ref,
        vector: await this.vectors.read(row.artifact, Number(row.dimension), call),
      })),
    );
  }
}

function assertVector(vector: Float32Array): void {
  if (vector.length === 0 || vector.some((value) => !Number.isFinite(value))) {
    throw appError("nous.vector_invalid", { details: { dimension: vector.length } });
  }
}
