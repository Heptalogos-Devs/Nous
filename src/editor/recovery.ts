import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  appError,
  AppError,
  decodeUtf8,
  errorCode,
  type CallOptions,
  type Json,
} from "@themelios/core";
import { z } from "zod";
import type { createManuscripts, RevisionRef } from "../manuscripts/index.js";

type Manuscripts = ReturnType<typeof createManuscripts>;
type ReplaceResult = Awaited<ReturnType<Manuscripts["replace"]>>;
type RecordTarget = Parameters<Manuscripts["read"]>[0]["target"];
type NamespaceSelector = Parameters<Manuscripts["read"]>[0]["namespace"];
type Kind = "note" | "journal";

const descriptorSchema = z.strictObject({
  id: z.uuid(),
  instanceId: z.uuid(),
  kind: z.enum(["note", "journal"]),
  target: z.string().min(1),
  expected: z.string().min(1),
});
type Descriptor = z.infer<typeof descriptorSchema>;

export interface RecoveryLocation {
  readonly session: string;
  readonly file: string;
}

/** Owns the external editor's durable working copy and its original compare-and-swap base. */
export class EditorRecovery {
  constructor(
    private readonly manuscripts: Manuscripts,
    private readonly root: string,
    private readonly instanceId: string,
    private readonly writable: boolean,
  ) {}

  async begin(
    input: {
      kind: Kind;
      target: RecordTarget;
      namespace?: NamespaceSelector;
    },
    options?: CallOptions,
  ): Promise<RecoveryLocation> {
    this.assertWritable();
    const { target, namespace } = input;
    const original = await this.manuscripts.read({ target, namespace }, options);
    if (original.ref.kind !== input.kind) {
      throw appError("nous.edit_kind_mismatch", {
        details: { expected: input.kind, actual: original.ref.kind },
      });
    }
    const descriptor: Descriptor = {
      id: randomUUID(),
      instanceId: this.instanceId,
      kind: input.kind,
      target: original.ref.identifier,
      expected: original.revision.identifier,
    };
    const location = this.location(descriptor.id);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(location.file, original.body, { flag: "wx", mode: 0o600, flush: true });
    await writeFile(location.session, JSON.stringify(descriptor) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    }).catch(async (error) => {
      await unlink(location.file).catch(() => undefined);
      throw error;
    });
    return location;
  }

  /** Preserve the working copy until the exact committed revision reaches its caller. */
  async commit(
    input: { session: string; kind?: Kind | undefined },
    deliver: (result: ReplaceResult) => Promise<void>,
    options?: CallOptions,
  ): Promise<void> {
    const result = await this.save(input, options);
    try {
      await deliver(result);
      await this.acknowledge({ ...input, revision: result.revision }, options);
    } catch (cause) {
      this.describeFailure(
        cause,
        this.resolveLocation(input.session).location,
        result.revision.identifier,
      );
    }
  }

  async save(
    input: { session: string; kind?: Kind | undefined },
    options?: CallOptions,
  ): Promise<ReplaceResult> {
    this.assertWritable();
    const { location, id } = this.resolveLocation(input.session);
    try {
      const descriptor = await this.load(location.session, id, input.kind);
      const body = decodeUtf8(await readRegularFile(location.file));
      return await this.manuscripts.replace(
        {
          target: descriptor.target,
          expected: descriptor.expected,
          body,
          writeKey: descriptor.id,
        },
        options,
      );
    } catch (cause) {
      return this.describeFailure(cause, location);
    }
  }

  async acknowledge(
    input: { session: string; kind?: Kind | undefined; revision: RevisionRef },
    options?: CallOptions,
  ): Promise<void> {
    this.assertWritable();
    const { location, id } = this.resolveLocation(input.session);
    try {
      const descriptor = await this.load(location.session, id, input.kind);
      const saved = await this.manuscripts.read({ target: input.revision }, options);
      if (saved.ref.identifier !== descriptor.target) throw appError("nous.edit_session_mismatch");
      if (decodeUtf8(await readRegularFile(location.file)) !== saved.body)
        throw appError("nous.edit_changed_during_save");
      await unlink(location.session);
      await unlink(location.file);
    } catch (cause) {
      this.describeFailure(cause, location, input.revision.identifier);
    }
  }

  private resolveLocation(session: string) {
    const absolute = resolve(session);
    const id = z.uuid().safeParse(basename(absolute, ".json"));
    if (dirname(absolute) !== this.root || !id.success || basename(absolute) !== id.data + ".json")
      throw appError("nous.edit_session_mismatch", { details: { session: absolute } });
    return { id: id.data, location: this.location(id.data) };
  }

  private describeFailure(cause: unknown, location: RecoveryLocation, saved?: string): never {
    const error = cause instanceof AppError ? cause : appError("nous.edit_io_failed", { cause });
    const details = error.details;
    throw appError(error.code, {
      ...(error.params === undefined ? {} : { params: error.params }),
      details: {
        ...(details && typeof details === "object" && !Array.isArray(details) ? details : {}),
        ...location,
        ...(saved === undefined ? {} : { saved }),
      } satisfies Json,
      retryable: error.retryable,
      cause,
    });
  }

  private assertWritable() {
    if (!this.writable)
      throw appError("runtime.read_only", { details: { operation: "editor.recovery" } });
  }

  private location(id: string): RecoveryLocation {
    return { session: join(this.root, id + ".json"), file: join(this.root, id + ".md") };
  }

  private async load(session: string, id: string, kind?: Kind): Promise<Descriptor> {
    let descriptor: Descriptor;
    try {
      descriptor = descriptorSchema.parse(JSON.parse(decodeUtf8(await readRegularFile(session))));
    } catch (cause) {
      throw appError(
        errorCode(cause) === "ENOENT" ? "nous.edit_session_missing" : "nous.edit_session_invalid",
        { cause },
      );
    }
    if (
      descriptor.id !== id ||
      descriptor.instanceId !== this.instanceId ||
      (kind && kind !== descriptor.kind)
    ) {
      throw appError("nous.edit_session_mismatch");
    }
    return descriptor;
  }
}

async function readRegularFile(path: string): Promise<Buffer> {
  const file = await lstat(path);
  if (!file.isFile()) throw appError("nous.edit_session_invalid", { details: { path } });
  return readFile(path);
}
