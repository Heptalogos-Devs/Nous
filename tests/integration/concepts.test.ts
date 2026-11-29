import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { openNousInstallation } from "../../src/app.js";

test("adopts stable meanings and preserves occurrence order across manuscript and concept changes", async () => {
  const temp = join(import.meta.dir, "../../temp/work");
  await mkdir(temp, { recursive: true });
  const installation = openNousInstallation(await mkdtemp(join(temp, "concepts-")));
  const instance = installation.instance("annotation");
  await instance.init();
  const session = await instance.open();
  try {
    const { manuscripts, concepts, annotations } = session.api;
    const journal = await manuscripts.createJournal({
      body: "# Garden\r\n\r\nThe seedlings leaned toward the window.\r\n\r\nI turned the pots to balance growth.\r\n",
    });
    const light = concepts.create({
      label: "Light response",
      description: "Plants orient their growth toward light.",
      aliases: ["Phototropism"],
    });
    expect(concepts.find({ text: "phototropism" })[0]!.ref).toEqual(light.ref);
    const proposed = await annotations.propose({
      target: journal.revision,
      knownConcepts: { candidate: light.ref },
      proposal: {
        concepts: [
          {
            key: "light",
            label: "Light response",
            description: "Reuse the supplied meaning.",
            reuseKey: "candidate",
          },
          {
            key: "placement",
            label: "Pot rotation",
            description: "How a pot is positioned and turned.",
          },
        ],
        occurrences: [
          { key: "o1", concept: "light", blocks: ["B2", "B3"] },
          { key: "o2", concept: "placement", blocks: ["B3"] },
        ],
        paths: [
          { key: "trace", label: "Observation and response", occurrences: ["o1", "o2", "o1"] },
        ],
      },
    });
    const before = manuscripts.captureIndex();
    const inactive = await annotations.adopt({
      target: journal.revision,
      result: proposed.resultRef,
      activate: false,
    });
    expect(inactive.annotation.active).toBe(false);
    expect(inactive.namespace.generation).toBe(before.namespace.generation);
    const [activated, repeated] = await Promise.all([
      annotations.adopt({ target: journal.revision, result: proposed.resultRef }),
      annotations.adopt({ target: journal.revision, result: proposed.resultRef }),
    ]);
    expect(activated.annotation.ref).toEqual(inactive.annotation.ref);
    expect(repeated.annotation.ref).toEqual(inactive.annotation.ref);
    expect(activated.namespace.generation).toBe(before.namespace.generation + 1);
    expect(repeated.namespace.generation).toBe(activated.namespace.generation);
    expect(activated.annotation.paths[0]!.occurrenceKeys).toEqual([
      "o1#1",
      "o1#2",
      "o2",
      "o1#1",
      "o1#2",
    ]);
    expect(await session.api.materials.text(activated.annotation.occurrences[0]!.selection)).toBe(
      "The seedlings leaned toward the window.",
    );
    const active = annotations.capture({
      namespace: before.namespace.ref,
      revisions: [journal.revision],
      expectedGeneration: activated.namespace.generation,
    });
    expect(active.annotations[0]!.bindings.light!.ref).toEqual(light.ref);

    const currentMeaning = concepts.revise({
      target: light.ref,
      label: "Directional light response",
      description: "A change in orientation due to directional illumination.",
    });
    expect(currentMeaning.ref.concept.id).toBe(light.ref.concept.id);
    expect(manuscripts.captureIndex().namespace.generation).toBe(activated.namespace.generation);
    expect(annotations.read({ target: inactive.annotation.ref }).bindings.light!.ref).toEqual(
      light.ref,
    );
    const superseding = await annotations.adopt({
      target: journal.revision,
      result: proposed.resultRef,
      bindings: { light: currentMeaning.ref },
      expectedActive: inactive.annotation.ref,
    });
    expect(superseding.annotation.ref).not.toEqual(inactive.annotation.ref);
    expect(annotations.read({ target: inactive.annotation.ref }).active).toBe(false);
    expect(() =>
      annotations.capture({
        namespace: before.namespace.ref,
        revisions: [journal.revision],
        expectedGeneration: activated.namespace.generation,
      }),
    ).toThrow("cognition.corpus_superseded");

    const revised = await manuscripts.replace({
      target: journal.revision,
      body: "# Garden revised\n\nThe flowers changed.",
    });
    expect(
      annotations.capture({ namespace: before.namespace.ref, revisions: [revised.revision] })
        .annotations,
    ).toEqual([]);
    expect(annotations.read({ target: superseding.annotation.ref }).revision).toEqual(
      journal.revision,
    );
    await expect(
      annotations.adopt({ target: revised.revision, result: proposed.resultRef }),
    ).rejects.toMatchObject({ code: "cognition.annotation_target_mismatch" });
  } finally {
    await session.close();
  }
});

test("reports a post-write model failure while returning the committed revision and refreshed search", async () => {
  const temp = join(import.meta.dir, "../../temp/work");
  const installation = openNousInstallation(await mkdtemp(join(temp, "post-write-")));
  const instance = installation.instance("maintenance");
  await instance.init();
  const session = await instance.open();
  try {
    const { manuscripts, wave } = session.api;
    const result = await manuscripts.createJournal({
      body: "# Recovery\n\nThe municipal archive is open.",
      after: { annotation: "run", refresh: "run", annotationModel: "missing" },
    });
    expect(result.maintenance).toMatchObject({
      annotation: { status: "failed", issue: { code: "model.binding_not_found" } },
      refresh: { status: "completed", records: 1, embedded: 0 },
    });
    const { hits } = await wave.query({ text: "municipal archive", mode: "lexical" });
    expect(hits[0]!.revision).toEqual(result.revision);
  } finally {
    await session.close();
  }
});
