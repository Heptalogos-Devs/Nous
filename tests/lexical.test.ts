import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Installation } from "@themelios/runtime";
import { createNousApplication } from "../src/index.ts";

test("lexical query returns the current Chinese manuscript and skips notes", async () => {
  const root = await mkdtemp(join(tmpdir(), "nous-lexical-"));
  try {
    const installation = Installation.at(root, createNousApplication());
    await installation.instance("default").init();
    const session = await installation.instance("default").open();
    try {
      const journal = await session.api.records.create("journal", {
        title: "河口",
        body: "这是一段关于河口生态的记录",
      });
      await session.api.records.create("journal", { body: "今天只写天气" });
      await session.api.records.create("note", { body: "河口出现在不被召回的笔记里" });
      const hits = await session.api.lexical.search({ text: "河口" });
      expect(hits.map((hit) => hit.ref)).toEqual([journal.revision.ref]);
      expect(hits[0]?.body).toContain("河口生态");
      const english = await session.api.records.create("journal", {
        body: "The estuary token stays searchable",
      });
      const mixed = await session.api.lexical.search({ text: "estuary" });
      expect(mixed.map((hit) => hit.ref)).toEqual([english.revision.ref]);
    } finally {
      await session.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
