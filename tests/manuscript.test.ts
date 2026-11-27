import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("a journal keeps exact text, old revisions, and a rejected edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-manuscript-"));
  try {
    const application = createNousApplication();
    const installation = Installation.at(root, application);
    await installation.instance("default").init();
    const body = "第一行\r\n第二行 café\n";
    const opened = await installation.instance("default").open();
    try {
      const created = await opened.api.records.create("journal", { body, title: "手记" });
      expect(created.changed).toBe(true);
      expect(created.revision.recall).toBe(true);
      const read = await opened.api.records.read({ target: created.revision.ref, blocks: true });
      expect(read.body).toBe(body);
      expect(read.blocks?.[0]?.text.startsWith("第一行\r\n")).toBe(true);
      const patched = await opened.api.records.patch("journal", {
        target: created.revision.record,
        expected: created.revision.ref,
        edits: [{ start: 0, end: Buffer.from("第一行").length, text: "改" }],
      });
      expect(patched.revision.ordinal).toBe(2);
      const old = await opened.api.records.read({ target: created.revision.ref, blocks: false, sources: false });
      expect(old.body).toBe(body);
      const current = await opened.api.records.read({ target: created.revision.record });
      expect(current.body.startsWith("改")).toBe(true);
      expect(current.currentOrdinal).toBe(2);
      await expect(
        opened.api.records.replace("journal", {
          target: created.revision.record,
          expected: created.revision.ref,
          body: "过期",
        }),
      ).rejects.toMatchObject({ code: "nous.revision_conflict" });
    } finally {
      await opened.close();
    }
    const reopened = await installation.instance("default").open();
    try {
      const listed = await reopened.api.records.list("journal", { limit: 10 });
      expect(listed).toHaveLength(1);
      const again = await reopened.api.records.read({ target: listed[0]!.record });
      expect(again.body.startsWith("改")).toBe(true);
      expect(again.ordinal).toBe(2);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
