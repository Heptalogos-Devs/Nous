import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("an editor file commits once and a later confirm does not create another revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-editor-"));
  try {
    const installation = Installation.at(root, createNousApplication());
    await installation.instance("default").init();
    const session = await installation.instance("default").open();
    try {
      const journal = await session.api.records.create("journal", { body: "原来的正文" });
      const started = await session.api.editor.begin({
        kind: "journal",
        target: journal.revision.record,
      });
      expect(await readFile(started.file, "utf8")).toBe("原来的正文");
      await writeFile(started.file, "编辑器里的正文");
      const saved = await session.api.editor.commit({ session: started.session, kind: "journal" });
      expect(saved.changed).toBe(true);
      expect(saved.revision.ordinal).toBe(2);
      expect(await readFile(started.file, "utf8")).toBe("编辑器里的正文");
      const confirmed = await session.api.editor.commit({ session: started.session });
      expect(confirmed.changed).toBe(false);
      expect(confirmed.revision.ref).toBe(saved.revision.ref);
      await expect(readFile(started.session, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const history = await session.api.records.history({ target: journal.revision.record });
      expect(history).toHaveLength(2);

      const next = await session.api.editor.begin({
        kind: "journal",
        target: journal.revision.record,
      });
      await writeFile(next.file, "还没提交的正文");
      await session.api.records.replace("journal", {
        target: journal.revision.record,
        expected: saved.revision.ref,
        body: "别人先改了",
      });
      await expect(
        session.api.editor.commit({ session: next.session, kind: "journal" }),
      ).rejects.toMatchObject({
        code: "nous.revision_conflict",
        details: { file: next.file, session: next.session },
      });
      expect(await readFile(next.file, "utf8")).toBe("还没提交的正文");
      await expect(session.api.editor.finish({ session: next.session })).rejects.toMatchObject({
        code: "nous.edit_unfinished",
      });
    } finally {
      await session.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
