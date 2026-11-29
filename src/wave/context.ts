import type { Materials } from "@themelios/content";
import { appError, parseValue, type CallOptions } from "@themelios/core";
import type { NamespaceRef } from "../manuscripts/index.js";
import {
  maxWorkContextBytes,
  workQueryContextSchema,
  type WorkQueryContext,
} from "../work/contracts.js";

/** Accept exact, already selected Work text and validate its persisted source selections. */
export async function resolveContext(
  materials: Materials,
  input: WorkQueryContext | undefined,
  namespace: NamespaceRef,
  options?: CallOptions,
) {
  if (!input) return undefined;
  const context = parseValue(workQueryContextSchema, input, "input.invalid");
  if (
    context.namespace.id !== namespace.id ||
    context.namespace.instanceId !== namespace.instanceId
  ) {
    throw appError("nous.wave_context_namespace");
  }
  const parts = [...context.fields, ...context.active];
  const size = parts.reduce((total, { text }) => total + Buffer.byteLength(text), 0);
  if (size > maxWorkContextBytes) {
    throw appError("nous.wave_context_large", { details: { size, limit: maxWorkContextBytes } });
  }
  for (const { text, selection } of parts) {
    if ((await materials.text(selection, options)) !== text) {
      throw appError("nous.wave_context_changed", { details: { ref: selection.ref } });
    }
  }
  return { context, texts: parts.map(({ text }) => text) };
}
