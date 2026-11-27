import {
  appError,
  decodeUtf8,
  throwIfAborted,
  type Range,
} from "@themelios/core";

export interface ByteEdit {
  start: number;
  end: number;
  text: string;
}

export interface LineSpan {
  index: number;
  start: number;
  end: number;
  text: string;
}

export interface TextHunk {
  beforeLine: number;
  afterLine: number;
  removed: string[];
  added: string[];
}

function boundary(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset > bytes.length) return false;
  if (offset === bytes.length) return true;
  return (bytes[offset]! & 0xc0) !== 0x80;
}

/** Apply non-overlapping UTF-8 byte edits. Adjacent edits are allowed. */
export function applyByteEdits(
  bytes: Uint8Array,
  edits: readonly ByteEdit[],
): Uint8Array {
  const ordered = [...edits].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  let cursor = 0;
  for (const edit of ordered) {
    if (
      !Number.isInteger(edit.start) ||
      !Number.isInteger(edit.end) ||
      edit.start < cursor ||
      edit.end < edit.start ||
      edit.end > bytes.length
    ) {
      throw appError("nous.edit_overlap", {
        details: { start: edit.start, end: edit.end },
      });
    }
    if (!boundary(bytes, edit.start) || !boundary(bytes, edit.end)) {
      throw appError("nous.text_boundary", {
        details: { start: edit.start, end: edit.end },
      });
    }
    const replacement = new TextEncoder().encode(edit.text);
    if (edit.text !== decodeUtf8(replacement)) {
      throw appError("nous.text_boundary", {
        details: { start: edit.start, end: edit.end },
      });
    }
    cursor = edit.end;
  }
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let at = 0;
  for (const edit of ordered) {
    chunks.push(bytes.subarray(at, edit.start), encoder.encode(edit.text));
    at = edit.end;
  }
  chunks.push(bytes.subarray(at));
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Line spans keep CRLF, LF, CR, and a final line that has no break. */
export function lineSpans(bytes: Uint8Array): LineSpan[] {
  if (bytes.length === 0) return [{ index: 1, start: 0, end: 0, text: "" }];
  const spans: LineSpan[] = [];
  let start = 0;
  let index = 1;
  for (let cursor = 0; cursor < bytes.length; cursor += 1) {
    const byte = bytes[cursor]!;
    if (byte !== 0x0a && byte !== 0x0d) continue;
    const end =
      byte === 0x0d && bytes[cursor + 1] === 0x0a ? cursor + 2 : cursor + 1;
    spans.push({
      index,
      start,
      end,
      text: decodeUtf8(bytes.subarray(start, end)),
    });
    start = end;
    cursor = end - 1;
    index += 1;
  }
  if (start < bytes.length) {
    spans.push({
      index,
      start,
      end: bytes.length,
      text: decodeUtf8(bytes.subarray(start)),
    });
  }
  return spans;
}

export function sliceText(bytes: Uint8Array, start: number, end: number): string {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end > bytes.length ||
    !boundary(bytes, start) ||
    !boundary(bytes, end)
  ) {
    throw appError("nous.text_boundary", { details: { start, end } });
  }
  return decodeUtf8(bytes.subarray(start, end));
}

export function assertTextRange(bytes: Uint8Array, range: Range | undefined): void {
  if (!range || range.kind !== "text") return;
  sliceText(bytes, range.start, range.end);
}

/** Exact changed middle after the shared line prefix and suffix. */
export function textDiff(before: Uint8Array, after: Uint8Array): TextHunk[] {
  const left = lineSpans(before);
  const right = lineSpans(after);
  let start = 0;
  while (
    start < left.length &&
    start < right.length &&
    left[start]!.text === right[start]!.text
  ) {
    start += 1;
  }
  let leftEnd = left.length - 1;
  let rightEnd = right.length - 1;
  while (
    leftEnd >= start &&
    rightEnd >= start &&
    left[leftEnd]!.text === right[rightEnd]!.text
  ) {
    leftEnd -= 1;
    rightEnd -= 1;
  }
  if (leftEnd < start && rightEnd < start) return [];
  return [
    {
      beforeLine: start + 1,
      afterLine: start + 1,
      removed: left.slice(start, leftEnd + 1).map((line) => line.text),
      added: right.slice(start, rightEnd + 1).map((line) => line.text),
    },
  ];
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export async function readStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      throwIfAborted(signal);
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      total += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
