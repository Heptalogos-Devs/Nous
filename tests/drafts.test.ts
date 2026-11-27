import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("adopting a draft checks the basis and a second adopt returns the same revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-draft-"));
  try {
    const installation = Installation.at(root, createNousApplication());
    await installation.instance("default").init();
    const session = await installation.instance("default").open();
    try {
      const journal = await session.api.records.create("journal", { body: "原稿" });
      const draft = await session.api.drafts.create({
        intent: "edit",
        basis: journal.revision.ref,
        body: "修改稿",
      });
      expect(draft.adopted).toBeUndefined();
      await session.api.records.replace("journal", {
        target: journal.revision.record,
        expected: journal.revision.ref,
        body: "别人先改了",
      });
      await expect(session.api.drafts.adopt({ target: draft.draft })).rejects.toMatchObject({
        code: "nous.revision_conflict",
      });
      const kept = await session.api.drafts.read({ target: draft.draft });
      expect(kept.body).toBe("修改稿");
      expect(kept.adopted).toBeUndefined();
      const fresh = await session.api.drafts.create({ intent: "new", body: "新的一篇" });
      const adopted = await session.api.drafts.adopt({ target: fresh.draft });
      const again = await session.api.drafts.adopt({ target: fresh.draft });
      expect(again.changed).toBe(false);
      expect(again.revision.ref).toBe(adopted.revision.ref);
      const revised = await session.api.drafts.revise({
        target: fresh.draft,
        body: "新的一篇，又改了一遍",
      });
      expect(revised.supersedes).toBe(fresh.draft);
      expect(revised.body).toContain("又改了一遍");
    } finally {
      await session.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
