import {
  createModel,
  NexusError,
  type CandidateInput,
  type ModelInput,
} from "@heptalogos/nexus";
import { appError } from "@themelios/core";

export interface CosineCandidate {
  id: bigint;
  documentId?: bigint;
  vector: Float32Array;
}

export interface CosineRow {
  id: bigint;
  documentId: bigint | null;
  value: number;
}

function fail(error: unknown): never {
  if (error instanceof NexusError) {
    throw appError("nous.nexus_failed", {
      details: { code: error.code, message: error.message },
      cause: error,
    });
  }
  throw error;
}

/** Ranks one candidate set with Nexus cosine. The native handles are closed before return. */
export async function rankCosine(input: {
  concepts: ModelInput["concepts"];
  sources: ModelInput["sources"];
  candidates: readonly CosineCandidate[];
  query: Float32Array;
  signal?: AbortSignal;
}): Promise<CosineRow[]> {
  if (input.concepts.length === 0 || input.candidates.length === 0) {
    throw appError("nous.nexus_failed", {
      details: { code: "input", message: "cosine needs concepts and candidates" },
    });
  }
  const dimension = input.concepts[0]!.vector.length;
  const model = await createModel(
    {
      dimension,
      concepts: input.concepts,
      sources: input.sources,
    },
    null,
    input.signal ? { signal: input.signal } : undefined,
  ).catch(fail);
  try {
    const vectors = new Float32Array(input.candidates.length * dimension);
    input.candidates.forEach((candidate, index) => {
      vectors.set(candidate.vector, index * dimension);
    });
    const candidateInput: CandidateInput = {
      dimension,
      ids: BigUint64Array.from(input.candidates.map((candidate) => candidate.id)),
      vectors,
      metadata: input.candidates.map((candidate) => ({
        id: candidate.id,
        ...(candidate.documentId === undefined ? {} : { documentId: candidate.documentId }),
      })),
    };
    const catalog = await model.bindCandidates(candidateInput).catch(fail);
    try {
      const observation = await model
        .observe({ vector: input.query }, null, input.signal ? { signal: input.signal } : undefined)
        .catch(fail);
      try {
        const result = await observation
          .evaluate(
            catalog,
            candidateInput.ids,
            { items: [{ kind: "cosine" }] },
            input.signal ? { signal: input.signal } : undefined,
          )
          .catch(fail);
        const cosine = result.readouts.find((readout) => readout.kind === "cosine");
        if (!cosine) {
          throw appError("nous.nexus_failed", {
            details: { code: "numeric", message: "cosine readout was absent" },
          });
        }
        return cosine.rows.map((row) => ({
          id: row.id,
          documentId: row.documentId,
          value: row.value,
        }));
      } finally {
        observation.close();
      }
    } finally {
      catalog.close();
    }
  } finally {
    model.close();
  }
}
