import type { ApplicationApi } from "@themelios/application";
import type { Results } from "@themelios/content";
import type { FeedbackView } from "../feedback/contracts.js";
import {
  appError,
  createFlow,
  parseJson,
  parseValue,
  resultValueSelection,
  selectionRangeKey,
  type CallOptions,
  type Completed,
  type Flow,
  type Json,
  type SavedResult,
  type Selection,
} from "@themelios/core";
import {
  composeTextChanges,
  normalizeGeneratedCitations,
  type DraftRef,
  type Manuscripts,
  type NamespaceRef,
  type RecordView,
  type SourceBinding,
  type SourceChoice,
  type TextChange,
} from "../manuscripts/index.js";
import {
  draftFromResultRequestSchema,
  editProposalSchema,
  generateWritingRequestSchema,
  writingContextSchema,
  type GenerateWritingRequest,
  type WritingContext,
  type WritingOutcome,
} from "./contracts.js";
import { writingTaskIds, type WritingVariables } from "./tasks.js";
import { withOperationDetails } from "../operation-error.js";

export {
  draftFromResultRequestSchema,
  generateWritingRequestSchema,
  writingOutcomeSchema,
  type GenerateWritingRequest,
  type WritingOutcome,
} from "./contracts.js";
export { writingTasks } from "./tasks.js";

interface WritingDependencies {
  manuscripts: Manuscripts;
  tasks: ApplicationApi["tasks"];
  results: Results;
  feedback?(input: { ref: string; namespace: NamespaceRef }): FeedbackView;
}

const noMaterialOutput = "!NO_MATERIAL!";

function exact(target: string | { identifier: string }): void {
  if (typeof target === "string" && !target.includes("@"))
    throw appError("input.expected_required", { details: { target } });
}

function sameSelection(left: Selection, right: Selection): boolean {
  return left.ref === right.ref && selectionRangeKey(left.range) === selectionRangeKey(right.range);
}

function actualSelections(result: SavedResult, context: WritingContext): SourceChoice[] {
  if (result.inputs.length !== context.slots.length)
    throw appError("cognition.writing_result_invalid", {
      details: { result: result.ref, reason: "unexpected number of material selections" },
    });
  const attached = new Map<string, Selection[]>();
  for (const [index, slot] of context.slots.entries()) {
    const delivered = writingInput(result, slot, index);
    if (slot.kind !== "source") continue;
    const selections = attached.get(slot.key) ?? [];
    for (const selected of delivered) {
      if (!selections.some((existing) => sameSelection(existing, selected)))
        selections.push(selected);
    }
    attached.set(slot.key, selections);
  }
  return context.citations.map(({ key, name, usage, ownerRevision }) => {
    const selections = attached.get(key);
    if (!selections?.length)
      throw appError("cognition.writing_result_invalid", {
        details: { result: result.ref, reason: "citation has no matching input", key },
      });
    return {
      key,
      name,
      usage,
      target: { selections, ...(ownerRevision && { revision: ownerRevision }) },
    };
  });
}

function writingInput(
  result: SavedResult,
  slot: WritingContext["slots"][number],
  index: number,
): Selection[] {
  const input = result.inputs[index]!;
  if (
    !sameSelection(input.source, slot.selection) ||
    input.role !== (slot.kind === "base" ? "context" : "primary")
  ) {
    throw appError("cognition.writing_result_invalid", {
      details: {
        result: result.ref,
        reason: "model input does not match its frozen selection",
        index,
      },
    });
  }
  if (slot.kind !== "source") return [];
  if (!input.coverage?.delivered.length) {
    throw appError("cognition.writing_result_invalid", {
      details: { result: result.ref, reason: "source had no delivered representation", index },
    });
  }
  return input.coverage.delivered.map(({ sourceRange }, partIndex) => {
    if (sourceRange === null) return input.source;
    if (sourceRange.kind === "timePoint") return input.delivered[partIndex]!;
    return { ref: input.source.ref, range: sourceRange };
  });
}

function proposedEdits(
  context: WritingContext,
  result: SavedResult,
  keys: ReadonlySet<string>,
): TextChange[] {
  const allowed = new Map<string, Selection>();
  for (const [index, slot] of context.slots.entries()) {
    const actualKey = result.inputs[index]?.key;
    if (slot.kind === "target" && actualKey) allowed.set(actualKey, slot.selection);
  }
  return parseValue(editProposalSchema, result.value, "model.output_invalid").edits.map((edit) => {
    const scope = allowed.get(edit.target);
    if (!scope)
      throw appError("cognition.edit_target_unknown", {
        details: { key: edit.target, result: result.ref },
      });
    const after = normalizeGeneratedCitations(edit.after, keys);
    return edit.action === "replace"
      ? { action: "replace_quote", scope, before: edit.before, after }
      : { action: edit.action, scope, anchor: edit.before, text: after };
  });
}

function savedContext(result: SavedResult): WritingContext {
  const details = result.producer.details;
  const payload =
    details && typeof details === "object" && !Array.isArray(details)
      ? details.nousWriting
      : undefined;
  const ctx = parseValue(writingContextSchema, payload, "cognition.writing_result_invalid");
  if (result.producer.kind !== "model" || result.producer.name !== writingTaskIds[ctx.intent])
    throw appError("cognition.writing_result_invalid", { details: { result: result.ref } });
  return ctx;
}

type RevisionWriting = Extract<GenerateWritingRequest, { intent: "edit" | "rewrite" }>;

function revisionWriting(input: GenerateWritingRequest): input is RevisionWriting {
  return "base" in input;
}

function reflectionChoices(input: GenerateWritingRequest): SourceChoice[] {
  if (input.intent !== "reflection") return [];
  return input.journals.map((target) => {
    exact(target);
    return { target };
  });
}

function writingNamespace(input: GenerateWritingRequest, base?: RecordView) {
  if (base) return base.namespace.ref;
  if (input.namespace !== undefined || input.intent !== "reflection") return input.namespace;
  const first = input.journals.find((journal) => typeof journal !== "string");
  if (first) return { instanceId: first.record.instanceId, id: first.record.namespaceId };
}

function checkWritingSources(
  intent: GenerateWritingRequest["intent"],
  citations: SourceBinding[],
  reflections: number,
) {
  const isJournal = ({ ownerRevision }: SourceBinding) => ownerRevision?.record.kind === "journal";
  if (intent === "reflection" && !citations.slice(0, reflections).every(isJournal)) {
    throw appError("input.invalid", {
      details: { reason: "reflection requires exact Journal sources" },
    });
  }
  if (intent === "new" && citations.some(isJournal)) {
    throw appError("cognition.writing_intent_required", {
      details: { expected: ["rewrite", "reflection"] },
    });
  }
}

function writingFacts(input: GenerateWritingRequest) {
  const values = revisionWriting(input)
    ? {
        changeKind: input.changeKind,
        reason: input.reason,
        feedbackRefs: input.feedbackRefs,
        feedbackMappings: input.feedbackMappings,
      }
    : {
        title: input.title,
        purpose: input.purpose,
        author: input.author,
        viewpoint: input.viewpoint,
      };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function promptVariables(
  input: GenerateWritingRequest,
  context: WritingContext,
  base: RecordView | undefined,
  feedback: WritingVariables["feedback"],
): WritingVariables {
  const metadata = revisionWriting(input) ? base : input;
  const names = new Map(context.citations.map(({ key, name }) => [key, name]));
  return {
    topic: "topic" in input ? (input.topic ?? null) : null,
    instruction: input.instruction ?? null,
    author: metadata?.author ?? null,
    viewpoint: metadata?.viewpoint ?? null,
    purpose: metadata?.purpose ?? null,
    inherited: (base?.citations ?? []).map(({ key, name }) => ({ key, name: name ?? null })),
    feedback,
    catalog: context.slots.map((slot) =>
      slot.kind === "source"
        ? { key: slot.key, kind: slot.kind, name: names.get(slot.key) ?? null }
        : { key: null, kind: slot.kind, name: null },
    ),
  };
}

/** Completes the four authoring intents through Themelios Tasks and retains their actual input graph. */
export function createWriting({ manuscripts, tasks, results, feedback }: WritingDependencies) {
  async function writingBase(input: GenerateWritingRequest, call: CallOptions) {
    if (!revisionWriting(input)) return;
    exact(input.base);
    const base = await manuscripts.read({ target: input.base, namespace: input.namespace }, call);
    if (input.intent === "rewrite" && base.ref.kind !== "journal")
      throw appError("input.invalid", { details: { reason: "rewriting requires a Journal" } });
    return base;
  }

  async function baseSlots(
    input: GenerateWritingRequest,
    base: RecordView | undefined,
    call: CallOptions,
  ): Promise<WritingContext["slots"]> {
    if (!base) return [];
    if (input.intent === "rewrite") return [{ kind: "base", selection: { ref: base.bodyRef } }];
    if (input.intent !== "edit") return [];
    const slots: WritingContext["slots"] = [];
    for (const range of input.targets) {
      if (range.start === range.end)
        throw appError("content.selection_invalid", { details: range });
      const selected = await manuscripts.read({ target: base.revision, range }, call);
      slots.push({ kind: "target", selection: selected.selection.selections[0]! });
    }
    return slots;
  }

  function feedbackOpinions(
    input: GenerateWritingRequest,
    namespace: NamespaceRef,
  ): WritingVariables["feedback"] {
    if (!revisionWriting(input)) return [];
    return (input.feedbackRefs ?? []).map((ref) => {
      if (!feedback) throw appError("cognition.feedback_unavailable");
      const { category, value, comment } = feedback({ ref, namespace });
      return {
        category,
        value,
        comment: comment ?? null,
        mapping: input.feedbackMappings?.[ref] ?? null,
      };
    });
  }

  async function prepare(input: GenerateWritingRequest, call: CallOptions) {
    const base = await writingBase(input, call);
    const reflections = reflectionChoices(input);
    const { namespace, citations } = await manuscripts.prepareSources(
      {
        namespace: writingNamespace(input, base),
        sources: [...reflections, ...(input.sources ?? [])],
        reserved: (base?.citations ?? []).map(({ key }) => key),
        prefix: base ? "N" : "S",
      },
      call,
    );
    checkWritingSources(input.intent, citations, reflections.length);
    const scope = await baseSlots(input, base, call);
    const context: WritingContext = {
      intent: input.intent,
      namespace: namespace.ref,
      citations,
      slots: [
        ...scope,
        ...citations.flatMap(({ key, selections }) =>
          selections.map((selection) => ({ kind: "source" as const, key, selection })),
        ),
      ],
      ...(base && { base: base.revision }),
      ...writingFacts(input),
    };
    return {
      context,
      variables: promptVariables(input, context, base, feedbackOpinions(input, namespace.ref)),
    };
  }

  async function formDraft(result: SavedResult, call: CallOptions): Promise<WritingOutcome> {
    const context = savedContext(result);
    const sources = actualSelections(result, context);
    const keys = new Set(sources.flatMap(({ key }) => (key === undefined ? [] : [key])));
    const base = context.base
      ? await manuscripts.read({ target: context.base, namespace: context.namespace }, call)
      : undefined;
    for (const citation of base?.citations ?? []) keys.add(citation.key);
    let body: string;
    let composition: Parameters<Manuscripts["createDraft"]>[2];
    if (context.intent === "edit") {
      if (!base)
        throw appError("cognition.writing_result_invalid", { details: { result: result.ref } });
      const assembled = composeTextChanges(
        base.bodyRef,
        base.body,
        proposedEdits(context, result, keys),
      );
      body = assembled.body;
      const original = { ref: base.bodyRef };
      const proposal = resultValueSelection(result.ref);
      const output = "draft.md";
      composition = {
        output,
        completed: {
          value: parseJson({
            base: base.revision,
            result: result.ref,
            normalizedEdits: assembled.edits,
          }),
          inputs: [
            { source: original, delivered: [original], role: "context" },
            { source: proposal, delivered: [proposal], role: "primary" },
          ],
          files: [
            {
              name: output,
              material: { name: output, mediaType: "text/markdown", bytes: Buffer.from(body) },
              sourceIndices: [0, 1],
            },
          ],
          producer: { kind: "application", name: "writing.compose" },
        },
      };
    } else {
      if (typeof result.value !== "string" || !result.value.trim())
        throw appError("model.output_invalid", { details: { result: result.ref } });
      if (result.value.trim() === noMaterialOutput) {
        if (context.intent === "rewrite")
          throw appError("model.output_invalid", { details: { result: result.ref } });
        return { status: "no_material", result: result.ref };
      }
      body = normalizeGeneratedCitations(result.value, keys);
    }
    const { slots: _slots, citations: _citations, ...draftMetadata } = context;
    const draft = await manuscripts.createDraft(
      {
        ...draftMetadata,
        body,
        sources,
        resultRef: result.ref,
        writeKey: `writing:${result.ref}`,
      },
      call,
      composition,
    );
    return { status: "draft", result: result.ref, draft };
  }

  function resultError(error: unknown, result: string, draft?: DraftRef): never {
    throw withOperationDetails(error, { result, ...(draft && { draft }) });
  }

  async function finishWriting(
    input: GenerateWritingRequest,
    context: WritingContext,
    original: Completed,
    call: CallOptions,
  ): Promise<WritingOutcome> {
    const modelFacts = original.producer.details ?? null;
    const modelDetails: Json =
      modelFacts && typeof modelFacts === "object" && !Array.isArray(modelFacts)
        ? modelFacts
        : { modelFacts };
    const rawFile =
      typeof original.value === "string"
        ? {
            name: "model-output.md",
            mediaType: "text/markdown",
            bytes: Buffer.from(original.value),
          }
        : {
            name: "model-output.json",
            mediaType: "application/json",
            bytes: Buffer.from(JSON.stringify(original.value)),
          };
    const result = await results.save(
      {
        ...original,
        files: [
          ...original.files,
          {
            name: rawFile.name,
            material: rawFile,
            sourceIndices: original.inputs.map((_, index) => index),
          },
        ],
        producer: {
          ...original.producer,
          details: parseJson({ ...modelDetails, nousWriting: context }),
        },
      },
      call,
    );
    let draft: DraftRef | undefined;
    try {
      const outcome = await formDraft(result, call);
      if (input.adoption === "save" && outcome.status === "draft") {
        draft = outcome.draft.ref;
        const record = await manuscripts.adoptDraft({ draft, after: input.after }, call);
        return {
          status: "adopted",
          result: result.ref,
          draft: { ...outcome.draft, adoptedRevision: record.revision },
          record,
        };
      }
      return outcome;
    } catch (error) {
      return resultError(error, result.ref, draft);
    }
  }

  function execute(
    raw: GenerateWritingRequest,
    streaming: boolean,
    options?: CallOptions,
  ): Flow<WritingOutcome> {
    const input = parseValue(generateWritingRequestSchema, raw, "input.invalid");
    return createFlow(
      "writing.generate",
      async function* (scope) {
        const call = { signal: scope.signal, onProgress: scope.progress };
        const { context, variables } = await prepare(input, call);
        const request = {
          task: writingTaskIds[input.intent],
          variables,
          materials: context.slots.map(({ kind, selection }) => ({
            source: selection,
            role: kind === "base" ? ("context" as const) : ("primary" as const),
          })),
          ...(input.model === undefined ? {} : { model: input.model }),
        };
        if (!streaming) return finishWriting(input, context, await tasks.run(request, call), call);
        for await (const event of tasks.stream(request, call)) {
          if (event.type === "result") return finishWriting(input, context, event.value, call);
          yield event;
        }
        throw appError("model.incomplete", { details: { task: request.task } });
      },
      options,
    );
  }

  return {
    async generate(raw: GenerateWritingRequest, options?: CallOptions): Promise<WritingOutcome> {
      for await (const event of execute(raw, false, options))
        if (event.type === "result") return event.value;
      throw appError("model.incomplete");
    },
    stream: (raw: GenerateWritingRequest, options?: CallOptions) => execute(raw, true, options),
    async draftFromResult(
      raw: { result: string },
      call: CallOptions = {},
    ): Promise<WritingOutcome> {
      const { result: ref } = parseValue(draftFromResultRequestSchema, raw, "input.invalid");
      try {
        return await formDraft(await results.read(ref, call), call);
      } catch (error) {
        return resultError(error, ref);
      }
    },
  };
}

export type Writing = ReturnType<typeof createWriting>;
