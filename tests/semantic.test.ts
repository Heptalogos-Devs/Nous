import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("semantic query ranks the current manuscript and skips notes and old revisions", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-semantic-"));
  try {
    const installation = Installation.at(root, createNousApplication());
    await installation.instance("default").init();
    const session = await installation.instance("default").open();
    try {
      const near = await session.api.records.create("journal", {
        title: "近处",
        body: "这条正文更接近查询",
      });
      const far = await session.api.records.create("journal", { body: "另一条正文" });
      const note = await session.api.records.create("note", { body: "笔记里的近邻" });
      await session.api.semantic.vectors.adopt({
        space: "documents",
        revision: near.revision.revision,
        vector: Float32Array.from([0.9, 0.1]),
        model: "fixture",
      });
      await session.api.semantic.vectors.adopt({
        space: "documents",
        revision: far.revision.revision,
        vector: Float32Array.from([0.1, 0.9]),
        model: "fixture",
      });
      await session.api.semantic.vectors.adopt({
        space: "documents",
        revision: note.revision.revision,
        vector: Float32Array.from([1, 0]),
        model: "fixture",
      });
      const hits = await session.api.semantic.search({
        space: "documents",
        vector: Float32Array.from([1, 0.2]),
      });
      expect(hits.map((hit) => hit.ref)).toEqual([near.revision.ref, far.revision.ref]);
      expect(hits[0]?.body).toContain("更接近查询");
      expect(hits[0]!.value).toBeGreaterThan(hits[1]!.value);
      const again = await session.api.semantic.vectors.adopt({
        space: "documents",
        revision: near.revision.revision,
        vector: Float32Array.from([0, 1]),
        model: "fixture",
      });
      expect(again.created).toBe(false);
      await expect(
        session.api.semantic.search({
          space: "documents",
          vector: Float32Array.from([1, 0, 0]),
        }),
      ).rejects.toMatchObject({ code: "nous.vector_invalid" });
      const replaced = await session.api.records.replace("journal", {
        target: near.revision.record,
        expected: near.revision.ref,
        body: "修订后的正文还没有向量",
      });
      const after = await session.api.semantic.search({
        space: "documents",
        vector: Float32Array.from([1, 0.2]),
      });
      expect(after.map((hit) => hit.ref)).toEqual([far.revision.ref]);
      expect(after.some((hit) => hit.ref === replaced.revision.ref)).toBe(false);
    } finally {
      await session.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
