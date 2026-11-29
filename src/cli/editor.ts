import { basename, dirname, join, resolve } from "node:path";
import { appError, AppError } from "@themelios/core";
import { cliInputError, type CliWiring } from "@themelios/transports/cli";
import { parseArgsStringToArgv } from "string-argv";
import type { NousApi } from "../app.js";
import type { RecoveryLocation } from "../editor/recovery.js";
import { editorOperation } from "../editor/operations.js";
import type { RecordOutcome } from "../manuscripts/index.js";
import { scope } from "./input.js";
import type { Command } from "commander";

interface EditOptions {
  resume?: string;
  namespace?: string;
  prepare?: boolean;
}

export function mountEditor(wiring: CliWiring<NousApi>, parent: Command, kind: "note" | "journal") {
  scope(
    parent.command("edit [target]").description("Edit a manuscript against its original revision."),
  )
    .option("--resume <session>", "save the working copy from a recovery session")
    .option("--prepare", "open a recovery session and print its file paths")
    .action(async (target: string | undefined, options: EditOptions) => {
      if (options.resume !== undefined) {
        if (target !== undefined || options.prepare || options.namespace !== undefined) {
          return cliInputError("Use --resume with the saved session path alone");
        }
        const session = resolve(wiring.cwd, options.resume);
        return commitEdit(wiring, kind, {
          session,
          file: join(dirname(session), basename(session, ".json") + ".md"),
        });
      }
      if (!target) return cliInputError("Supply a manuscript target or --resume <session>");
      const location = await wiring.call<RecoveryLocation>(editorOperation.begin, {
        kind,
        target,
        namespace: options.namespace,
      });
      if (options.prepare) return wiring.emit(location);
      await openEditor(location, wiring.cwd, wiring.signal);
      await commitEdit(wiring, kind, location);
    });
}

async function commitEdit(
  wiring: CliWiring<NousApi>,
  kind: "note" | "journal",
  location: RecoveryLocation,
) {
  try {
    let delivered: RecordOutcome | undefined;
    await wiring.invoke(editorOperation.save, () => ({ session: location.session, kind }), {
      delivered: (value) => {
        delivered = value as RecordOutcome;
      },
    });
    if (!delivered) throw appError("internal.unexpected");
    await wiring.call(editorOperation.acknowledge, {
      session: location.session,
      kind,
      revision: delivered.revision,
    });
  } catch (error) {
    if (
      error instanceof AppError &&
      error.details &&
      typeof error.details === "object" &&
      "session" in error.details
    ) {
      throw error;
    }
    const cause =
      error instanceof AppError ? error : appError("nous.edit_io_failed", { cause: error });
    const details = cause.details;
    throw appError(cause.code, {
      details: {
        ...(details && typeof details === "object" && !Array.isArray(details) ? details : {}),
        ...location,
      },
      retryable: cause.retryable,
      cause: error,
    });
  }
}

async function openEditor(location: RecoveryLocation, cwd: string, signal?: AbortSignal) {
  const command = process.env.VISUAL?.trim() || process.env.EDITOR?.trim();
  const argv = command ? parseArgsStringToArgv(command) : [];
  if (argv.length === 0) throw appError("nous.editor_missing", { details: { ...location } });
  try {
    signal?.throwIfAborted();
    const child = Bun.spawn([...argv, location.file], {
      cwd,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      ...(signal === undefined ? {} : { signal }),
    });
    const status = await child.exited;
    if (status !== 0 || signal?.aborted) {
      throw appError("nous.editor_failed", { details: { ...location, status } });
    }
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw appError("nous.editor_failed", { details: { ...location }, cause });
  }
}
