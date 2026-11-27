import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("a new concept meaning leaves the old annotation on its original sense", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-concept-"));
  try {
    const installation = Installation.at(root, createNousApplication());
    await installation.instance("default").init();
    const session = await installation.instance("default").open();
    try {
      const journal = await session.api.records.create("journal", { body: "阿尔法在河边。" });
      const concept = await session.api.concepts.create({ statement: "一条河" });
      const marked = await session.api.concepts.annotate({
        target: journal.revision.ref,
        concept: concept.concept,
        range: { kind: "text", start: 0, end: 9 },
      });
      expect(marked.senseOrdinal).toBe(1);
      const revised = await session.api.concepts.revise({
        target: concept.concept,
        statement: "可通行的水道",
      });
      expect(revised.ordinal).toBe(2);
      const kept = await session.api.concepts.readAnnotations({ target: journal.revision.ref });
      expect(kept).toHaveLength(1);
      expect(kept[0]?.sense).toBe(concept.sense);
      expect(kept[0]?.senseOrdinal).toBe(1);
      const current = await session.api.concepts.read({ target: concept.concept });
      expect(current.ordinal).toBe(2);
      expect(current.statement).toBe("可通行的水道");
    } finally {
      await session.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
