import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { appError, AppError, type CallOptions, type Json } from "@themelios/core";
import type { Configuration } from "@themelios/runtime/settings";
import { z } from "zod";
import {
  afterWriteSchema,
  type ReadResult,
  type RevisionView,
  type WriteResult,
} from "../cognition/contracts.ts";
import { revisionRef } from "../cognition/identity.ts";
import type { Records } from "../cognition/records.ts";
import type { NousSettings } from "../app/settings.ts";

const sessionSchema = z.strictObject({
  id: z.uuid(),
  instanceId: z.uuid(),
  kind: z.enum(["note", "journal"]),
  target: z.string().min(1),
  namespace: z.string().min(1),
  expected: z.string().min(1),
  originalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  afterWrite: afterWriteSchema,
});

type EditSessionFile = z.output<typeof sessionSchema>;

export interface EditStart {
  session: string;
  file: string;
  target: string;
  expected: string;
  kind: "note" | "journal";
  command?: string;
}

/** Keeps an editor file until the caller has observed the saved revision. */
export class Editor {
  constructor(
    private readonly options: {
      records: Records;
      instanceId: string;
      stateDir: string;
      configuration: Configuration<NousSettings>;
    },
  ) {}

  async begin(
    input: {
      kind: "note" | "journal";
      target: string;
      namespace?: string;
      afterWrite?: EditSessionFile["afterWrite"];
    },
    call?: CallOptions,
  ): Promise<EditStart> {
    const read = await this.options.records.read(
      {
        target: input.target,
        ...(input.namespace ? { namespace: input.namespace } : {}),
      },
      call,
    );
    if (read.kind !== input.kind) {
      throw appError("nous.cross_object", { details: { target: input.target, kind: input.kind } });
    }
    if (read.ordinal !== read.currentOrdinal) {
      throw appError("nous.revision_conflict", {
        details: {
          current: revisionRef(read.record, read.currentOrdinal),
          requested: read.ref,
        },
      });
    }
    const id = randomUUID();
    const directory = this.directory();
    await mkdir(directory, { recursive: true });
    const descriptor = join(directory, `${id}.json`);
    const file = join(directory, `${id}.md`);
    const session: EditSessionFile = {
      id,
      instanceId: this.options.instanceId,
      kind: input.kind,
      target: read.record,
      namespace: read.namespace,
      expected: read.ref,
      originalDigest: digest(read.body),
      ...(input.afterWrite ? { afterWrite: input.afterWrite } : {}),
    };
    await writeFile(descriptor, JSON.stringify(session, null, 2), { flag: "wx" });
    try {
      await writeFile(file, read.body, { flag: "wx" });
    } catch (error) {
      await rm(descriptor, { force: true });
      throw error;
    }
    const command = this.options.configuration.snapshot().nous.editing.command;
    return {
      session: descriptor,
      file,
      target: read.record,
      expected: read.ref,
      kind: input.kind,
      ...(command ? { command } : {}),
    };
  }

  async commit(
    input: { session: string; kind?: "note" | "journal" },
    call?: CallOptions,
  ): Promise<WriteResult> {
    const loaded = await this.load(input.session, input.kind);
    const text = await this.text(loaded.file);
    const basis = await this.options.records.read(
      { target: loaded.session.expected, namespace: loaded.session.namespace },
      call,
    );
    if (digest(basis.body) !== loaded.session.originalDigest) {
      throw appError("nous.edit_session_invalid", { details: { session: loaded.descriptor } });
    }
    const head = await this.options.records.read(
      { target: loaded.session.target, namespace: loaded.session.namespace },
      call,
    );
    if (head.body === text) {
      await this.clear(loaded);
      return unchanged(head);
    }
    try {
      return await this.options.records.replace(
        loaded.session.kind,
        {
          target: loaded.session.target,
          expected: loaded.session.expected,
          namespace: loaded.session.namespace,
          body: text,
          ...(loaded.session.afterWrite ? { afterWrite: loaded.session.afterWrite } : {}),
        },
        call,
      );
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "nous.revision_conflict") throw error;
      throw appError(error.code, {
        details: {
          ...recordDetails(error.details),
          file: loaded.file,
          session: loaded.descriptor,
        },
        cause: error,
      });
    }
  }

  async finish(input: { session: string }): Promise<{ cleared: boolean }> {
    const descriptor = this.contained(input.session);
    try {
      await readFile(descriptor);
    } catch (error) {
      if (isMissing(error)) return { cleared: true };
      throw error;
    }
    const loaded = await this.load(descriptor);
    const text = await this.text(loaded.file);
    const head = await this.options.records.read({
      target: loaded.session.target,
      namespace: loaded.session.namespace,
    });
    if (head.body !== text) {
      throw appError("nous.edit_unfinished", {
        details: { session: loaded.descriptor, file: loaded.file, current: head.ref },
      });
    }
    await this.clear(loaded);
    return { cleared: true };
  }

  private directory(): string {
    return join(this.options.stateDir, "recovery", "edits");
  }

  private contained(session: string): string {
    const directory = resolve(this.directory());
    const descriptor = resolve(session);
    const fromRoot = relative(directory, descriptor);
    if (fromRoot.startsWith("..") || isAbsolute(fromRoot) || !descriptor.endsWith(".json")) {
      throw appError("nous.edit_session_mismatch", { details: { session } });
    }
    return descriptor;
  }

  private async load(session: string, kind?: "note" | "journal") {
    const descriptor = this.contained(session);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(descriptor, "utf8"));
    } catch (error) {
      throw appError("nous.edit_session_invalid", { details: { session: descriptor }, cause: error });
    }
    const result = sessionSchema.safeParse(parsed);
    if (!result.success) {
      throw appError("nous.edit_session_invalid", { details: { session: descriptor } });
    }
    if (
      result.data.instanceId !== this.options.instanceId ||
      basename(descriptor, ".json") !== result.data.id ||
      (kind !== undefined && kind !== result.data.kind)
    ) {
      throw appError("nous.edit_session_mismatch", { details: { session: descriptor } });
    }
    return { descriptor, file: join(this.directory(), `${result.data.id}.md`), session: result.data };
  }

  private async text(file: string): Promise<string> {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file));
    } catch (error) {
      throw appError("nous.edit_session_invalid", { details: { file }, cause: error });
    }
  }

  private async clear(loaded: { descriptor: string; file: string }): Promise<void> {
    await rm(loaded.file, { force: true });
    await rm(loaded.descriptor, { force: true });
  }
}

function digest(text: string): string {
  return createHash("sha256").update(new TextEncoder().encode(text)).digest("hex");
}

function unchanged(read: ReadResult): WriteResult {
  return {
    changed: false,
    partial: false,
    revision: revisionOf(read),
    maintenance: { status: "not_requested" },
  };
}

function revisionOf(read: ReadResult): RevisionView {
  return {
    namespace: read.namespace,
    namespaceId: read.namespaceId,
    record: read.record,
    revision: read.revision,
    ordinal: read.ordinal,
    ref: read.ref,
    kind: read.kind,
    ...(read.title === undefined ? {} : { title: read.title }),
    ...(read.author === undefined ? {} : { author: read.author }),
    ...(read.viewpoint === undefined ? {} : { viewpoint: read.viewpoint }),
    ...(read.purpose === undefined ? {} : { purpose: read.purpose }),
    recall: read.recall,
    archived: read.archived,
    bodyRef: read.bodyRef,
    recordedAt: read.recordedAt,
    recordedSeq: read.recordedSeq,
    currentOrdinal: read.currentOrdinal,
    generation: read.generation,
  };
}

function recordDetails(details: Json | undefined): Record<string, Json> {
  if (details && typeof details === "object" && !Array.isArray(details)) return details;
  return {};
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
