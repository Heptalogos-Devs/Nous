import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { collectContent, createContent } from "@themelios/content";
import { contentSchemaSql } from "@themelios/content/schema";
import { inlineText } from "@themelios/core";
import { Cas, Database } from "@themelios/storage";
import { openNousInstallation } from "../../src/app.js";
import {
  createManuscripts,
  manuscriptSchemaSql,
  recordViewSchema,
} from "../../src/manuscripts/index.js";

async function instance() {
  const root = join(import.meta.dir, "../../temp/work");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "manuscripts-"));
  const dbOptions = { path: join(dir, "main.sqlite"), formatId: "nous" };
  const instanceId = randomUUID();
  const database = Database.init({
    ...dbOptions,
    schemaSql: `${contentSchemaSql}\n${manuscriptSchemaSql}`,
  });
  const objectDir = join(dir, "objects");
  const cas = await Cas.open(objectDir);
  const { materials } = createContent({ database, cas });
  const records = createManuscripts({ database, materials, instanceId });
  return {
    database,
    cas,
    materials,
    records,
    async reopen() {
      database.close();
      await cas.close();
      const restarted = Database.open(dbOptions);
      const reopenedCas = await Cas.open(objectDir);
      const { materials: reopenedMaterials } = createContent({
        database: restarted,
        cas: reopenedCas,
      });
      return {
        database: restarted,
        cas: reopenedCas,
        records: createManuscripts({
          database: restarted,
          materials: reopenedMaterials,
          instanceId,
        }),
      };
    },
  };
}

describe("written manuscripts", () => {
  test("preserves Unicode boundaries and exact disjoint citations across corrections, collection and reopen", async () => {
    const setup = await instance();
    const { records, materials, database, cas } = setup;
    const remembered = await records.addNote({ body: "甲😀乙\r\n丙丁" });
    const origin = await records.read({ target: remembered.revision });
    const exact = {
      revision: origin.revision,
      selections: [
        { ref: origin.bodyRef, range: { kind: "text" as const, start: 3, end: 7 } },
        { ref: origin.bodyRef, range: { kind: "text" as const, start: 12, end: 15 } },
      ],
    };
    const raw = await materials.accept(inlineText("An independently supplied quotation."));
    const journal = await records.createJournal({
      body: "# 现场\r\n\r\n[原稿][quote] 与 [外部](source:S2)。\r\n\r\n[quote]: source:S1\r\n\r\n`[示例](source:ignored)`",
      sources: [
        { target: exact, usage: "current_basis" },
        { target: raw, usage: "inspiration" },
      ],
    });
    const citation = await records.read({ target: journal.revision, sources: true });
    expect(recordViewSchema.parse(citation).sourceViews.S1!.map((view) => view.text)).toEqual([
      "😀",
      "丙",
    ]);
    expect(citation.citations[0]!.ownerRevision).toEqual(origin.revision);
    expect(citation.title).toBe("现场");
    expect(records.captureIndex().records.map(({ ref }) => ref.id)).toEqual([journal.ref.id]);

    const next = await records.apply({
      target: origin.revision,
      changeKind: "correction",
      changes: [
        {
          action: "replace_selection",
          selection: exact.selections[0]!,
          expectedText: "😀",
          replacement: "🙂",
        },
      ],
    });
    expect((await records.read({ target: next.revision })).body).toBe("甲🙂乙\r\n丙丁");
    expect((await records.diff({ left: origin.revision, right: next.revision })).unified).toContain(
      "+甲🙂乙",
    );
    expect(records.captureIndex().records).toEqual([]);
    expect(records.captureIndex({ includeReview: true }).records[0]!.needsReview).toBe(true);
    await expect(
      records.apply({
        target: next.revision,
        changes: [
          {
            action: "replace_selection",
            selection: {
              ref: (await records.read({ target: next.revision })).bodyRef,
              range: { kind: "text", start: 4, end: 6 },
            },
            expectedText: "🙂",
            replacement: "x",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "content.selection_invalid" });

    materials.release(raw.ref);
    await collectContent(database, cas);
    const reopened = await setup.reopen();
    try {
      const historical = await reopened.records.read({
        target: journal.revision.identifier,
        sources: true,
      });
      expect(historical.sourceViews.S1!.map((view) => view.text)).toEqual(["😀", "丙"]);
      expect(historical.sourceViews.S2![0]!.text).toBe("An independently supplied quotation.");
      expect(
        reopened.records
          .history({ target: remembered.ref })
          .map(({ revision }) => revision.ordinal),
      ).toEqual([1, 2]);
    } finally {
      reopened.database.close();
      await reopened.cas.close();
    }
  });

  test("applies a recovered editor save and a draft adoption only once", async () => {
    const { records, database, cas } = await instance();
    try {
      const namespace = records.createNamespace({ name: "research" });
      records.selectNamespace({ namespace: namespace.ref });
      records.renameNamespace({ namespace: namespace.ref, name: "archive" });
      records.createNamespace({ name: "research" });
      const original = await records.createJournal({ body: "# 起稿\n\n旧正文" });
      expect(original.namespace.ref).toEqual(namespace.ref);
      await expect(
        records.read({ target: original.revision, namespace: "research" }),
      ).rejects.toMatchObject({ code: "cognition.namespace_mismatch" });
      const edit = {
        target: original.ref,
        expected: original.revision,
        body: "# 编辑稿\n\n新版正文",
        writeKey: "interrupted editor",
      };
      const [saved, repeated] = await Promise.all([records.replace(edit), records.replace(edit)]);
      expect(saved.revision).toEqual(repeated.revision);
      const next = await records.replace({ target: saved.revision, body: "# 后续版本" });
      expect((await records.replace(edit)).revision).toEqual(saved.revision);
      await expect(records.replace({ ...edit, body: "不同内容" })).rejects.toMatchObject({
        code: "input.write_key_reused",
      });

      const request = {
        intent: "edit" as const,
        base: next.revision,
        body: "# 拟采用\n\n[缺少绑定](source:S1)",
        writeKey: "proposed",
      };
      const [invalid, duplicate] = await Promise.all([
        records.createDraft(request),
        records.createDraft(request),
      ]);
      expect(duplicate.ref).toEqual(invalid.ref);
      await expect(records.adoptDraft({ draft: invalid.ref })).rejects.toMatchObject({
        code: "cognition.source_unknown",
      });
      expect((await records.read({ target: original.ref })).revision).toEqual(next.revision);
      const fixed = await records.reviseDraft({
        draft: invalid.ref,
        body: "# 拟采用\n\n[原稿](source:S1)",
        sourceChanges: { add: [{ target: original.revision }] },
      });
      const [first, second] = await Promise.all([
        records.adoptDraft({ draft: fixed.ref }),
        records.adoptDraft({ draft: fixed.ref }),
      ]);
      expect(first.revision).toEqual(second.revision);
      expect((await records.readDraft({ draft: fixed.ref })).adoptedRevision).toEqual(
        first.revision,
      );
      expect((await records.readDraft({ draft: invalid.ref })).adoptedRevision).toBeUndefined();
      expect(
        (await records.read({ target: first.revision, sources: true })).sourceViews.S1![0]!.text,
      ).toContain("旧正文");
      expect(records.history({ target: original.ref })).toHaveLength(4);
      const stale = await records.createDraft({
        intent: "edit",
        base: next.revision,
        body: "旧基准上的草稿",
      });
      await expect(records.adoptDraft({ draft: stale.ref })).rejects.toMatchObject({
        code: "cognition.revision_conflict",
        details: { current: first.revision, expected: next.revision, draft: stale.ref },
      });
      expect((await records.readDraft({ draft: stale.ref })).body).toBe("旧基准上的草稿");

      records.archive({ target: first.revision });
      expect(records.captureIndex().records).toEqual([]);
      records.restore({ target: first.revision });
      records.setRecall({ target: first.revision, enabled: false });
      expect(records.captureIndex().records).toEqual([]);
      expect((await records.read({ target: first.revision })).archived).toBe(false);
      expect(records.history({ target: original.ref })).toHaveLength(4);
    } finally {
      database.close();
      await cas.close();
    }
  });
});

test("adopts draft feedback and its exact revision in the same transaction", async () => {
  const temp = join(import.meta.dir, "../../temp/work");
  const installation = openNousInstallation(await mkdtemp(join(temp, "draft-feedback-")));
  const instance = installation.instance("feedback");
  await instance.init();
  const session = await instance.open();
  try {
    const { manuscripts, feedback } = session.api;
    const journal = await manuscripts.createJournal({ body: "The garden closed on Thursday." });
    const opinion = await feedback.record({
      target: { kind: "revision", revision: journal.revision },
      category: "accuracy",
      value: "negative",
      comment: "It closed on Friday.",
    });
    const near = await manuscripts.replace({
      target: journal.revision,
      body: "The city garden closed on Thursday.",
    });
    const wrong = await manuscripts.createDraft({
      intent: "edit",
      base: near.revision,
      body: "The city garden closed on Friday.",
      feedbackRefs: [opinion.ref],
    });
    await expect(manuscripts.adoptDraft({ draft: wrong.ref })).rejects.toMatchObject({
      code: "feedback.mapping_required",
    });
    expect((await manuscripts.read({ target: journal.ref })).revision).toEqual(near.revision);
    expect((await manuscripts.readDraft({ draft: wrong.ref })).adoptedRevision).toBeUndefined();
    expect(feedback.read({ ref: opinion.ref }).resolution).toBeUndefined();

    const draft = await manuscripts.createDraft({
      intent: "edit",
      base: near.revision,
      body: wrong.body,
      feedbackRefs: [opinion.ref],
      feedbackMappings: {
        [opinion.ref]: "The location wording changed and the day is still incorrect.",
      },
    });
    const adopted = await manuscripts.adoptDraft({ draft: draft.ref });
    expect(feedback.read({ ref: opinion.ref }).resolution?.appliedRevision).toEqual(
      adopted.revision,
    );
    expect((await manuscripts.readDraft({ draft: draft.ref })).adoptedRevision).toEqual(
      adopted.revision,
    );
    expect((await manuscripts.adoptDraft({ draft: draft.ref })).revision).toEqual(adopted.revision);
  } finally {
    await session.close();
  }
});
