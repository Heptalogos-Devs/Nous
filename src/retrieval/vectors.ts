import { appError, systemClock, type CallOptions } from "@themelios/core";
import type { Materials } from "@themelios/content";
import type { Database } from "@themelios/storage";
import { readStream } from "../cognition/text-view.ts";

export interface StoredVector {
  inputKey: string;
  blob: string;
  artifact: string;
  dimension: number;
  record: string;
  ordinal: number;
  vector: Float32Array;
}

export function vectorBytes(vector: Float32Array): Uint8Array {
  const copy = new Uint8Array(vector.byteLength);
  copy.set(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
  return copy;
}

export function vectorFromBytes(bytes: Uint8Array, dimension: number): Float32Array {
  if (bytes.byteLength !== dimension * 4) {
    throw appError("nous.vector_invalid", {
      details: { dimension, bytes: bytes.byteLength },
    });
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Float32Array(copy.buffer);
}

/** Saves one adopted document vector for an exact revision. The same input keeps the first row. */
export class VectorStore {
  constructor(
    private readonly options: {
      database: Database;
      materials: Materials;
    },
  ) {}

  adopt(
    input: {
      space: string;
      revision: string;
      vector: Float32Array;
      model: string;
    },
    call?: CallOptions,
  ): Promise<{ inputKey: string; created: boolean }> {
    if (input.vector.length === 0 || input.vector.some((value) => !Number.isFinite(value))) {
      return Promise.reject(
        appError("nous.vector_invalid", { details: { dimension: input.vector.length } }),
      );
    }
    const bytes = vectorBytes(input.vector);
    return this.options.materials.adopt(
      {
        bytes,
        mediaType: "application/octet-stream",
        origin: {
          kind: "application",
          capturedAt: systemClock.now(),
          metadata: { nous: "embedding", space: input.space, revision: input.revision },
        },
      },
      (tx, selection) => {
        const blob = tx.sql
          .query<{ blob_ref: string }, [string]>("SELECT blob_ref FROM artifacts WHERE ref = ?")
          .get(selection.ref);
        if (!blob) {
          throw appError("nous.vector_invalid", { details: { revision: input.revision } });
        }
        const changes = tx.sql.run(
          `INSERT INTO nous_embeddings
           (space_key, purpose, input_key, vector_blob, dimension, model_ref, recorded_seq)
           VALUES (?, 'document', ?, ?, ?, ?, ?)
           ON CONFLICT(space_key, purpose, input_key) DO NOTHING`,
          input.space,
          input.revision,
          blob.blob_ref,
          input.vector.length,
          input.model,
          tx.seq,
        ).changes;
        return { inputKey: input.revision, created: changes === 1 };
      },
      call,
    );
  }

  async read(artifact: string, dimension: number, call?: CallOptions): Promise<Float32Array> {
    const opened = await this.options.materials.read(artifact, call);
    return vectorFromBytes(await readStream(opened.body, call?.signal), dimension);
  }
}
