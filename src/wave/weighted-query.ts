import { appError, type CallOptions } from "@themelios/core";
import type { Embeddings, EmbeddingModels } from "./embeddings.js";

interface WeightedText {
  text: string;
  weight: number;
}

/** Combines the actual query direction and explicit context weights in Nexus. */
export async function queryDirection(
  native: typeof import("@heptalogos/nexus"),
  embeddings: Embeddings,
  models: EmbeddingModels,
  model: string,
  base: string | Float32Array,
  fragments: readonly WeightedText[],
  options?: CallOptions,
) {
  const content = [
    ...(typeof base === "string" && base.trim() ? [{ text: base, weight: 1 }] : []),
    ...fragments.filter(({ text, weight }) => text.trim() && weight > 0),
  ];
  const vectors = await embeddings.queryVectors(
    models,
    model,
    content.map(({ text }) => text),
    options,
  );
  const items: { vector: Float32Array; weight: number }[] = content.map(({ weight }, index) => ({
    vector: vectors[index]!,
    weight,
  }));
  if (typeof base !== "string") items.unshift({ vector: base, weight: 1 });
  if (items.length === 1) return items[0]!.vector;
  const result =
    items.length > 1
      ? await native.weightedProjection(items, options?.signal ? { signal: options.signal } : {})
      : undefined;
  if (!result) throw appError("nous.wave_query_directionless");
  return result;
}
