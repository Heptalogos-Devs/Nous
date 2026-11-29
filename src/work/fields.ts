import { type ArtifactRef, type Selection } from "@themelios/core";
import type { WorkState } from "./contracts.js";

const markdown = "text/markdown";
const appendFields = [
  ["objective", "Objective"],
  ["focus", "Focus"],
  ["progress", "Progress"],
] as const;

/** These offsets address the bytes of the single durable Markdown representation. */
export function renderWork(state: WorkState, body: string) {
  const parts: string[] = [];
  const spans: Record<string, { kind: "text"; start: number; end: number }> = Object.create(null);
  let length = 0;
  const put = (value: string) => {
    parts.push(value);
    length += Buffer.byteLength(value);
  };
  const field = (key: string, value: string) => {
    const start = length;
    put(value);
    spans[key] = { kind: "text", start, end: length };
    put("\n\n");
  };

  put("# ");
  field("title", state.title);
  for (const [key, heading] of appendFields) {
    const value = state[key];
    if (value) {
      put(`## ${heading}\n\n`);
      field(key, value);
    }
  }
  if (state.decisions.length) put("## Decisions\n\n");
  for (const item of state.decisions) {
    put(`### ${item.key} · ${item.state}\n\n`);
    field("decision:" + item.key, item.statement);
  }
  if (state.questions.length) put("## Questions\n\n");
  for (const item of state.questions) {
    put(`### ${item.key} · ${item.state}\n\n`);
    field("question:" + item.key, item.question);
  }
  if (state.blockers.length) put("## Blockers\n\n");
  state.blockers.forEach((item, index) => field("blocker:" + (index + 1), item));
  if (body) put("## Notes\n\n");
  field("body", body);
  return { body: parts.join(""), mediaType: markdown, spans };
}

export function workSelections(
  ref: ArtifactRef,
  spans: ReturnType<typeof renderWork>["spans"],
): Record<string, Selection> {
  return Object.fromEntries(Object.entries(spans).map(([key, range]) => [key, { ref, range }]));
}

export function linkedSelections(state: WorkState) {
  return [
    ...state.active,
    ...state.related,
    ...state.decisions.flatMap(({ basis }) => basis),
    ...state.questions.flatMap(({ references }) => references),
  ];
}
