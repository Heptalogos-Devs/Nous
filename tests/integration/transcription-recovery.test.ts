import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { speechTranscriptionRecipe } from "@themelios/models";
import { openNousInstallation } from "../../src/app.js";

function wav(): Buffer {
  const samples = 16_000 * 3;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24);
  bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}

test("keeps completed speech available when a later description fails", async () => {
  const calls: string[] = [];
  let unavailable = true;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/audio/transcriptions")) {
        await request.formData();
        calls.push("speech");
        return Response.json({ text: "The original audio passage." });
      }
      await request.json();
      calls.push("describe");
      if (unavailable) return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
      return Response.json({
        id: "description",
        model: "writer",
        object: "chat.completion",
        created: 0,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "A saved speech description." },
          },
        ],
      });
    },
  });
  const temp = join(import.meta.dir, "../../temp/work");
  await mkdir(temp, { recursive: true });
  const instance = openNousInstallation(await mkdtemp(join(temp, "speech-recovery-"))).instance(
    "speech",
  );
  await instance.init();
  let session = await instance.open();
  try {
    await session.configuration.set("/models/connections/local", {
      protocol: "openai-compatible",
      baseURL: new URL("v1", provider.url).href,
    });
    await session.configuration.set("/models/bindings/speech", {
      connection: "local",
      providerModel: "speech",
      capabilities: {
        operations: ["transcribe"],
        inputMimeTypes: ["audio/wav"],
        needs: ["speech"],
        structuredOutput: false,
        streaming: false,
      },
    });
    await session.configuration.set("/models/bindings/writer", {
      connection: "local",
      providerModel: "writer",
      capabilities: {
        operations: ["generate"],
        inputMimeTypes: ["text/*"],
        needs: ["text"],
        structuredOutput: false,
        streaming: false,
      },
    });
    await session.configuration.set("/models/tasks/describe-media", {
      model: "writer",
      preparation: {
        models: [{ mediaType: "audio/*", recipe: speechTranscriptionRecipe, model: "speech" }],
      },
    });
    const original = await session.api.materials.accept({ bytes: wav(), mediaType: "audio/wav" });
    const range = { kind: "time" as const, startMs: 1000, endMs: 2000 };
    const request = {
      source: { artifact: original.ref, range },
      strategy: "description_only" as const,
    };
    let transcript: string | undefined;
    try {
      await session.api.mediaTools.analyze(request);
    } catch (error) {
      const refs = (error as { details: { completedRepresentations: string[] } }).details
        .completedRepresentations;
      if (!refs?.length) throw error;
      expect(error).toMatchObject({ code: "model.unavailable" });
      transcript = refs[0];
    }
    expect(transcript).toBeDefined();
    expect(calls).toEqual(["speech", "describe"]);
    await session.close();
    session = await instance.open();
    unavailable = false;
    const resumed = await session.api.mediaTools.analyze(request);
    expect(resumed.descriptions[0]!.value).toBe("A saved speech description.");
    expect(calls).toEqual(["speech", "describe", "describe"]);
    const saved = await session.api.results.read(transcript!);
    expect(saved.inputs[0]!.source).toEqual({ ref: original.ref, range });
    expect(await session.api.materials.text(saved.files[0]!.material)).toBe(
      "The original audio passage.",
    );
  } finally {
    await session.close();
    provider.stop(true);
  }
});
