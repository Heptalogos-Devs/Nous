import { withOperationDetails } from "../operation-error.js";
import { createHash } from "node:crypto";
import type { Materials, Results } from "@themelios/content";
import {
  AppError,
  appError,
  inlineText,
  parseJson,
  throwIfAborted,
  type ArtifactRef,
  type CallOptions,
  type Material,
  type Selection,
} from "@themelios/core";
import type { EmbeddingSpace, Models } from "@themelios/models";
import type { Database } from "@themelios/storage";

const batchSize = 32;
const vectorMediaType = "application/vnd.nous.row-major-float32-le";
const cellBytes = Float32Array.BYTES_PER_ELEMENT;

export const vectorSchemaSql = `
  CREATE TABLE nous_embedding_rows (
    fingerprint TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('document', 'query')),
    input_hash TEXT NOT NULL,
    artifact_ref TEXT NOT NULL REFERENCES artifacts(ref),
    result_ref TEXT NOT NULL REFERENCES artifacts(ref),
    row_index INTEGER NOT NULL CHECK(row_index >= 0),
    space_id TEXT NOT NULL,
    dimensions INTEGER NOT NULL CHECK(dimensions > 0),
    PRIMARY KEY (fingerprint, purpose, input_hash),
    UNIQUE (artifact_ref, row_index)
  ) STRICT, WITHOUT ROWID;
`;

export type EmbeddingPurpose = EmbeddingSpace["purposes"][number];
export type EmbeddingModels = Pick<Models, "describe" | "fingerprint" | "embed">;
export interface EmbeddingInput {
  text: string;
  source?: Selection;
  delivered?: Selection;
}
export interface VectorRef {
  artifact: ArtifactRef;
  index: number;
  purpose: EmbeddingPurpose;
  space: string;
  dimensions: number;
  fingerprint: string;
}
interface VectorRow {
  input_hash: string;
  artifact_ref: ArtifactRef;
  result_ref: ArtifactRef;
  row_index: bigint;
  space_id: string;
  dimensions: bigint;
}
type Profile = EmbeddingSpace & { fingerprint: string };
type WaveProfile = Pick<Profile, "id" | "dimensions" | "normalization" | "fingerprint">;

export function digest(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function reference(profile: Profile, purpose: EmbeddingPurpose, row: VectorRow): VectorRef {
  return {
    artifact: row.artifact_ref,
    index: Number(row.row_index),
    purpose,
    space: profile.id,
    dimensions: profile.dimensions,
    fingerprint: profile.fingerprint,
  };
}

function unpack(
  bytes: DataView,
  artifact: string,
  index: number,
  dimensions: number,
): Float32Array {
  const stride = dimensions * cellBytes;
  const offset = index * stride;
  if (bytes.byteLength % stride !== 0 || offset + stride > bytes.byteLength)
    throw appError("nous.wave_vector_invalid", { details: { ref: artifact, dimensions, index } });
  return Float32Array.from({ length: dimensions }, (_, i) =>
    bytes.getFloat32(offset + i * cellBytes, true),
  );
}

/** Reuses the canonical provider input and purpose across Wave and user-facing embedding operations. */
export class Embeddings {
  constructor(
    private readonly database: Database,
    private readonly materials: Materials,
    private readonly writable: boolean,
    private readonly results: Results,
  ) {}

  queryVectors(models: EmbeddingModels, model: string, texts: string[], options?: CallOptions) {
    return texts.length
      ? encode(
          models,
          model,
          texts,
          "query",
          configuredEmbeddingSpace(models, model, "query"),
          options,
        )
      : Promise.resolve([]);
  }

  async documents(
    models: EmbeddingModels,
    model: string,
    space: WaveProfile,
    input: string[],
    options?: CallOptions,
  ) {
    const profile = configuredEmbeddingSpace(models, model, "document");
    if (profile.fingerprint !== space.fingerprint)
      throw appError("nous.wave_space_changed", { details: { model } });
    const { vectors } = await this.rows(
      models,
      model,
      profile,
      input.map((text) => ({ text })),
      "document",
      options,
    );
    const values = new Float32Array(vectors.length * space.dimensions);
    for (const [index, vector] of vectors.entries()) values.set(vector, index * space.dimensions);
    return { dimension: space.dimensions, values };
  }

  async ensure(
    models: EmbeddingModels,
    model: string,
    input: readonly EmbeddingInput[],
    purpose: EmbeddingPurpose,
    options?: CallOptions,
  ) {
    const space = configuredEmbeddingSpace(models, model, purpose);
    this.database.requireWritable("embedding.ensure");
    if (!input.length) throw appError("embedding.empty_input");
    const { references, results } = await this.rows(models, model, space, input, purpose, options);
    return { model, space, purpose, rows: references, results };
  }

  /** Reads a durable vector by its exact saved row and configured embedding identity. */
  async readVector(ref: VectorRef, options?: CallOptions) {
    const row = this.database.read(({ sql }) =>
      sql
        .query<{ index: bigint }, [string, EmbeddingPurpose, string, number, string, number]>(
          `
      SELECT row_index AS "index" FROM nous_embedding_rows WHERE fingerprint = ? AND purpose = ?
      AND artifact_ref = ? AND row_index = ? AND space_id = ? AND dimensions = ?
    `,
        )
        .get(ref.fingerprint, ref.purpose, ref.artifact, ref.index, ref.space, ref.dimensions),
    );
    if (!row) throw appError("embedding.vector_not_found", { details: parseJson(ref) });
    const bytes = await this.bytes(ref.artifact, options);
    return unpack(bytes, ref.artifact, ref.index, ref.dimensions);
  }

  private async rows(
    models: EmbeddingModels,
    model: string,
    profile: Profile,
    input: readonly EmbeddingInput[],
    purpose: EmbeddingPurpose,
    options?: CallOptions,
  ) {
    const keys = input.map(({ text }) => digest(text));
    const unique = new Map(keys.map((key, index) => [key, input[index]!]));
    const found = this.locate(profile.fingerprint, purpose, [...unique.keys()]);
    const transient = new Map<string, Float32Array>();
    const missing = [...unique].filter(([key]) => !found.has(key));
    for (let begin = 0; begin < missing.length; begin += batchSize) {
      throwIfAborted(options?.signal);
      const batch = missing.slice(begin, begin + batchSize);
      const batchKeys = batch.map(([key]) => key);
      try {
        const computed = await encode(
          models,
          model,
          batch.map(([, { text }]) => text),
          purpose,
          profile,
          options,
        );
        if (this.writable) {
          await this.store(model, profile, purpose, batch, computed, options);
          for (const [key, row] of this.locate(profile.fingerprint, purpose, batchKeys))
            found.set(key, row);
        } else {
          for (const [index, key] of batchKeys.entries()) transient.set(key, computed[index]!);
        }
      } catch (cause) {
        const completed = keys.flatMap((key, index) =>
          found.has(key) || transient.has(key) ? [index] : [],
        );
        const complete = new Set(completed);
        throw withOperationDetails(cause, {
          completed,
          unfinished: keys.flatMap((_, index) => (complete.has(index) ? [] : [index])),
        });
      }
    }
    const vectors = await this.readRows(found, transient, profile.dimensions, options);
    return {
      vectors: keys.map((key) => vectors.get(key)!),
      references: keys.flatMap((key) =>
        found.has(key) ? [reference(profile, purpose, found.get(key)!)] : [],
      ),
      results: [...new Set([...found.values()].map(({ result_ref }) => result_ref))],
    };
  }

  private async readRows(
    found: Map<string, VectorRow>,
    transient: Map<string, Float32Array>,
    dimension: number,
    options?: CallOptions,
  ) {
    const vectors = new Map(transient);
    const byArtifact = Map.groupBy([...found.values()], ({ artifact_ref }) => artifact_ref);
    for (const [artifact, rows] of byArtifact) {
      const bytes = await this.bytes(artifact, options);
      for (const row of rows)
        vectors.set(row.input_hash, unpack(bytes, artifact, Number(row.row_index), dimension));
    }
    return vectors;
  }

  private locate(fingerprint: string, purpose: EmbeddingPurpose, keys: readonly string[]) {
    if (!keys.length) return new Map<string, VectorRow>();
    const rows = this.database.read(({ sql }) =>
      sql
        .query<VectorRow, [string, string, string]>(
          `
      SELECT input_hash, artifact_ref, result_ref, row_index, space_id, dimensions FROM nous_embedding_rows
      WHERE fingerprint = ? AND purpose = ? AND input_hash IN (SELECT value FROM json_each(?))
    `,
        )
        .all(fingerprint, purpose, JSON.stringify(keys)),
    );
    return new Map(rows.map((row) => [row.input_hash, row]));
  }

  private async bytes(ref: ArtifactRef, options?: CallOptions) {
    throwIfAborted(options?.signal);
    const { body } = await this.materials.read(ref, options);
    return new DataView(await new Response(body).arrayBuffer());
  }

  private async store(
    model: string,
    profile: Profile,
    purpose: EmbeddingPurpose,
    batch: [string, EmbeddingInput][],
    vectors: Float32Array[],
    options?: CallOptions,
  ) {
    const { dimensions, fingerprint, id } = profile;
    const bytes = new Uint8Array(batch.length * dimensions * cellBytes);
    const encoded = new DataView(bytes.buffer);
    for (const [row, vector] of vectors.entries())
      for (const [column, value] of vector.entries())
        encoded.setFloat32((row * dimensions + column) * cellBytes, value, true);
    const file = { name: "vectors.f32", bytes, mediaType: vectorMediaType };
    const insert = (
      sql: import("@themelios/storage").WriteTransaction["sql"],
      vector: ArtifactRef,
      result: ArtifactRef,
    ) => {
      const add =
        sql.query(`INSERT INTO nous_embedding_rows (fingerprint, purpose, input_hash, artifact_ref, result_ref, row_index, space_id, dimensions)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (fingerprint, purpose, input_hash) DO NOTHING`);
      let changed = 0;
      for (const [index, [key]] of batch.entries())
        changed += Number(
          add.run(fingerprint, purpose, key, vector, result, index, id, dimensions).changes,
        );
      if (!changed) throw appError("embedding.batch_reused");
    };
    try {
      const source = batch.map(([, input]): Material => input.source ?? inlineText(input.text));
      await this.results.adopt(
        {
          value: parseJson({ model, space: profile, purpose, rows: batch.length }),
          inputs: source.map((item, index) => ({
            source: item,
            delivered: [batch[index]![1].delivered ?? item],
            role: "primary",
          })),
          files: [
            { name: file.name, material: file, sourceIndices: source.map((_, index) => index) },
          ],
          producer: {
            kind: "model",
            name: "embedding.ensure",
            details: { model, fingerprint, purpose },
          },
        },
        (tx, saved) => insert(tx.sql, saved.files[0]!.material.ref, saved.ref),
        options,
      );
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "embedding.batch_reused") throw error;
    }
  }
}

export function configuredEmbeddingSpace(
  models: EmbeddingModels,
  model: string,
  purpose?: EmbeddingPurpose,
): Profile {
  const space = models.describe(model).embeddingSpace;
  if (!space || (purpose && !space.purposes.includes(purpose)))
    throw appError("embedding.space_invalid", { details: { model, ...(purpose && { purpose }) } });
  return { ...space, fingerprint: models.fingerprint(model) };
}

export function embeddingProfile(models: EmbeddingModels, model: string) {
  const space = configuredEmbeddingSpace(models, model);
  if (
    space.metric !== "cosine" ||
    !space.purposes.includes("document") ||
    !space.purposes.includes("query")
  )
    throw appError("nous.wave_space_invalid", { details: { model } });
  const { id, dimensions, normalization, fingerprint } = space;
  return { id, dimensions, normalization, fingerprint } satisfies WaveProfile;
}

async function encode(
  models: EmbeddingModels,
  model: string,
  texts: string[],
  purpose: EmbeddingPurpose,
  space: Profile,
  options?: CallOptions,
) {
  const embedded = await models.embed(
    { model, purpose, inputs: texts.map((text) => [{ kind: "text", text }]) },
    options,
  );
  if (
    embedded.vectors.length !== texts.length ||
    embedded.space.dimensions !== space.dimensions ||
    embedded.space.id !== space.id
  )
    throw appError("nous.wave_vector_invalid", {
      details: { model, purpose, dimensions: space.dimensions },
    });
  return embedded.vectors.map((row) => {
    const vector = Float32Array.from(row);
    if (
      vector.length !== space.dimensions ||
      vector.some((value) => !Number.isFinite(value)) ||
      (space.metric === "cosine" && !vector.some((value) => value !== 0))
    )
      throw appError("nous.wave_vector_invalid", {
        details: { model, purpose, dimensions: space.dimensions },
      });
    return vector;
  });
}
