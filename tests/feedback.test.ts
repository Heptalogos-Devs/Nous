import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("feedback stays attached and shows review when its current basis moves", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-feedback-"));
  try {
    const installation = Installation.at(root, createNousApplication());
    await installation.instance("default").init();
    const session = await installation.instance("default").open();
    try {
      const basis = await session.api.records.create("journal", { body: "依据原文" });
      const derived = await session.api.records.create("journal", {
        body: "转述",
        sources: [{ role: "current_basis", kind: "source", target: basis.revision.ref }],
      });
      const feedback = await session.api.feedback.record({
        target: derived.revision.ref,
        category: "useful",
        opinion: "保留这次转述",
      });
      expect(feedback.needsReview).toBe(false);
      await session.api.records.replace("journal", {
        target: basis.revision.record,
        expected: basis.revision.ref,
        body: "依据已改",
      });
      const stale = await session.api.feedback.read({ target: feedback.feedback });
      expect(stale.needsReview).toBe(true);
      expect(stale.opinion).toBe("保留这次转述");
      const resolved = await session.api.feedback.resolve({
        feedback: feedback.feedback,
        revision: derived.revision.ref,
      });
      expect(resolved.status).toBe("resolved");
      expect(resolved.correction).toBe(derived.revision.ref);
    } finally {
      await session.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
