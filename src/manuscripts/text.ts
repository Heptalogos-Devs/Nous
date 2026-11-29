import type { Materials } from "@themelios/content";
import {
  appError,
  decodeUtf8,
  selectUtf8,
  type ArtifactRef,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import { createTwoFilesPatch } from "diff";
import type { ManuscriptBody, TextChange } from "./contracts.js";
import { manuscriptMarkdown } from "./markdown.js";

interface Replacement {
  start: number;
  end: number;
  bytes: Uint8Array;
}

function utf8(text: string): Buffer {
  if (!text.isWellFormed())
    throw appError("content.decode_failed", { details: { reason: "invalid Unicode in input" } });
  return Buffer.from(text, "utf8");
}

export function prepareMarkdown(text: string, existing?: ArtifactRef) {
  const bytes = utf8(text);
  if (!text.trim()) throw appError("input.empty_body");
  return {
    text,
    existing,
    input: { bytes, mediaType: "text/markdown" },
    markdown: manuscriptMarkdown(text),
  };
}

export async function loadMarkdown(materials: Materials, body: ManuscriptBody, call?: CallOptions) {
  if (typeof body === "string") return prepareMarkdown(body);
  const { mediaType } = materials.inspect(body.ref);
  if (
    (mediaType !== "text/markdown" && mediaType !== "text/plain") ||
    (body.range && body.range.kind !== "text")
  )
    throw appError("input.markdown_required", { details: { artifact: body.ref, mediaType } });
  return prepareMarkdown(await materials.text(body, call), body.range ? undefined : body.ref);
}

export function unifiedDiff(left: string, right: string, before: string, after: string): string {
  if (before === after) return "";
  const patch = createTwoFilesPatch(left, right, before, after, "", "", { timeout: 2_000 });
  if (patch === undefined) throw appError("cognition.diff_too_large", { details: { left, right } });
  return patch;
}

function bodyRange(ref: ArtifactRef, bytes: Uint8Array, selection: Selection) {
  if (selection.ref !== ref || (selection.range && selection.range.kind !== "text"))
    throw appError("cognition.edit_scope_mismatch", {
      details: { expected: ref, actual: selection.ref },
    });
  return selection.range ?? { start: 0, end: bytes.length };
}

function resolveChange(ref: ArtifactRef, bytes: Buffer, change: TextChange): Replacement {
  const range = bodyRange(
    ref,
    bytes,
    change.action === "replace_selection" ? change.selection : change.scope,
  );
  const scoped = Buffer.from(selectUtf8(bytes, range));
  if (change.action === "replace_selection") {
    if (!scoped.equals(utf8(change.expectedText)))
      throw appError("cognition.edit_text_mismatch", { details: range });
    return { start: range.start, end: range.end, bytes: utf8(change.replacement) };
  }

  const match = utf8(change.action === "replace_quote" ? change.before : change.anchor);
  const first = scoped.indexOf(match);
  if (first < 0) throw appError("cognition.edit_text_mismatch", { details: range });
  const start = range.start + first;
  const end = start + match.length;
  const second = scoped.indexOf(match, first + 1);
  if (second >= 0) {
    const matches = [{ start, end }];
    for (let offset = second; offset >= 0; offset = scoped.indexOf(match, offset + 1))
      matches.push({ start: range.start + offset, end: range.start + offset + match.length });
    throw appError("cognition.edit_ambiguous", { details: { matches } });
  }
  if (change.action === "replace_quote") return { start, end, bytes: utf8(change.after) };
  const insertion = change.action === "insert_before" ? start : end;
  return { start: insertion, end: insertion, bytes: utf8(change.text) };
}

/** Edits all refer to one immutable byte coordinate space. */
export function applyTextChanges(
  ref: ArtifactRef,
  text: string,
  changes: readonly TextChange[],
): string {
  return composeTextChanges(ref, text, changes).body;
}

export function composeTextChanges(ref: ArtifactRef, text: string, changes: readonly TextChange[]) {
  const bytes = utf8(text);
  const edits = changes
    .map((change) => resolveChange(ref, bytes, change))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const output: Uint8Array[] = [];
  let consumed = 0;
  let previous: Replacement | undefined;
  for (const edit of edits) {
    if (
      previous &&
      (previous.end > edit.start ||
        (previous.end === edit.start &&
          (previous.start === previous.end || edit.start === edit.end)))
    )
      throw appError("cognition.edit_overlap", { details: { start: edit.start, end: edit.end } });
    output.push(bytes.subarray(consumed, edit.start), edit.bytes);
    consumed = edit.end;
    previous = edit;
  }
  output.push(bytes.subarray(consumed));
  return {
    body: decodeUtf8(Buffer.concat(output)),
    edits: edits.map(({ start, end, bytes: replacement }) => ({
      startByte: start,
      endByte: end,
      before: decodeUtf8(bytes.subarray(start, end)),
      after: decodeUtf8(replacement),
    })),
  };
}
