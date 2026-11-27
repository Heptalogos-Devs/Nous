import { spawn } from "node:child_process";
import { appError } from "@themelios/core";

/** Runs the configured editor and appends the recovery file path. */
export function openEditor(command: string, file: string): Promise<void> {
  const [bin, ...args] = commandArgs(command);
  if (!bin) throw appError("nous.editor_missing", { details: { file } });
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, [...args, file], { stdio: "inherit" });
    child.once("error", (error) => {
      reject(appError("nous.editor_failed", { details: { file, command }, cause: error }));
    });
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(appError("nous.editor_failed", { details: { file, exitCode: code ?? -1 } }));
    });
  });
}

function commandArgs(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)]
    .map((match) => match[1] ?? match[2] ?? match[3] ?? "")
    .filter((part) => part.length > 0);
}
