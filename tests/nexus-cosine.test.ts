import { expect, test } from "bun:test";
import { rankCosine } from "../src/retrieval/nexus.ts";

test("Nous cosine ranking comes from the Nexus node binding", async () => {
  const rows = await rankCosine({
    concepts: [
      { id: 10n, vector: Float32Array.from([1, 0]), label: "cache" },
      { id: 20n, vector: Float32Array.from([0, 1]), label: "index" },
    ],
    sources: [
      { id: 100n, origin: "independent", paths: [[10n, 20n]] },
      { id: 200n, origin: "independent", paths: [[20n, 10n]] },
    ],
    candidates: [
      { id: 1001n, documentId: 7n, vector: Float32Array.from([0.9, 0.2]) },
      { id: 1002n, documentId: 8n, vector: Float32Array.from([0.1, 0.9]) },
    ],
    query: Float32Array.from([1, 0.2]),
  });
  expect(rows.map((row) => row.id)).toEqual([1001n, 1002n]);
  expect(rows[0]!.value).toBeGreaterThan(rows[1]!.value);
  expect(rows[0]!.documentId).toBe(7n);
});
