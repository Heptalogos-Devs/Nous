import type { ApplicationTasks } from "@themelios/application";
import type { Materials, Results } from "@themelios/content";
import {
  AppError,
  appError,
  parseJson,
  parseValue,
  selectionRangeKey,
  type CallOptions,
  type SavedResult,
  type Selection,
} from "@themelios/core";
import type { Database } from "@themelios/storage";
import { recordTargetIn, request } from "../manuscripts/identities.js";
import { revisionIn } from "../manuscripts/record-store.js";
import { exactConceptIn } from "./concepts.js";
import {
  annotationContextSchema,
  annotationProposalSchema,
  annotationRequests,
  type AnnotationContext,
  type AnnotationProposal,
  type AnnotationProposalView,
  type AnnotationRequest,
  type AnnotationView,
  type ConceptRevisionView,
} from "./contracts.js";
import { annotationTaskId } from "./tasks.js";

export interface AnnotationDependencies {
  database: Database;
  instanceId: string;
  materials: Materials;
  results: Results;
  tasks: ApplicationTasks;
}

function unique<V extends { key: string }>(values: readonly V[]): Map<string, V> {
  const map = new Map<string, V>();
  for (const value of values) {
    if (map.has(value.key))
      throw appError("cognition.annotation_duplicate_key", { details: { key: value.key } });
    map.set(value.key, value);
  }
  return map;
}

function requireKey<V>(values: ReadonlyMap<string, V>, key: string, kind: string): V {
  const value = values.get(key);
  if (value === undefined)
    throw appError("cognition.annotation_unknown_key", { details: { key, kind } });
  return value;
}

export function preparePositions(
  proposal: AnnotationProposal,
  context: AnnotationContext,
): Pick<AnnotationView, "occurrences" | "paths"> {
  const concepts = unique(proposal.concepts);
  const blocks = unique(context.blocks);
  unique(proposal.occurrences);
  unique(proposal.paths);
  for (const value of concepts.values()) {
    if (value.reuseKey && !Object.hasOwn(context.candidates, value.reuseKey))
      throw appError("cognition.annotation_unknown_key", {
        details: { key: value.reuseKey, kind: "candidate" },
      });
  }
  const byProposal = new Map<string, string[]>();
  const occurrences = proposal.occurrences.flatMap((occurrence) => {
    const { key, concept: conceptKey } = occurrence;
    requireKey(concepts, conceptKey, "concept");
    const entries = occurrence.blocks.map((block, index) => ({
      conceptKey,
      key: occurrence.blocks.length === 1 ? key : `${key}#${index + 1}`,
      selection: requireKey(blocks, block, "block").selection,
    }));
    byProposal.set(
      key,
      entries.map((entry) => entry.key),
    );
    return entries;
  });
  const paths = proposal.paths.map(({ key, label, occurrences }) => ({
    key,
    label,
    occurrenceKeys: occurrences.flatMap((occurrence) =>
      requireKey(byProposal, occurrence, "occurrence"),
    ),
  }));
  return { occurrences, paths };
}

function sameSelection(left: Selection, right: Selection): boolean {
  return left.ref === right.ref && selectionRangeKey(left.range) === selectionRangeKey(right.range);
}

export async function currentBlocks(materials: Materials, bodyRef: string, call?: CallOptions) {
  const parserProfile = materials.inspect(bodyRef).mediaType;
  const blocks = (await materials.structure(bodyRef, call)).map(({ selection }, index) => ({
    key: `B${index + 1}`,
    selection,
  }));
  return { parserProfile, blocks };
}

function parseStoredProposal(result: SavedResult): AnnotationProposalView {
  const details = result.producer.details;
  if (
    result.producer.name !== annotationTaskId ||
    (result.producer.kind !== "model" && result.producer.kind !== "application")
  )
    throw appError("cognition.annotation_proposal_invalid", { details: { result: result.ref } });
  const context = parseValue(
    annotationContextSchema,
    details && typeof details === "object" && !Array.isArray(details)
      ? details.nousAnnotation
      : undefined,
    "cognition.annotation_proposal_invalid",
  );
  const raw = parseValue(
    annotationProposalSchema,
    result.value,
    "cognition.annotation_proposal_invalid",
  );
  let proposal = raw;
  if (result.producer.kind === "model") {
    if (result.inputs.length !== context.blocks.length)
      throw appError("cognition.annotation_proposal_invalid", { details: { result: result.ref } });
    const blockKeys = new Map<string, string>();
    for (const [index, input] of result.inputs.entries()) {
      const frozen = context.blocks[index]!;
      if (!input.key || input.role !== "primary" || !sameSelection(input.source, frozen.selection))
        throw appError("cognition.annotation_proposal_invalid", {
          details: { result: result.ref, index },
        });
      blockKeys.set(input.key, frozen.key);
    }
    proposal = {
      ...raw,
      occurrences: raw.occurrences.map((occurrence) => ({
        ...occurrence,
        blocks: occurrence.blocks.map((key) => requireKey(blockKeys, key, "attachment")),
      })),
    };
  }
  preparePositions(proposal, context);
  return { ...context, proposal, resultRef: result.ref };
}

export function proposalOperations({
  database,
  instanceId,
  materials,
  results,
  tasks,
}: AnnotationDependencies) {
  return {
    async propose(
      raw: AnnotationRequest<"propose">,
      call?: CallOptions,
    ): Promise<AnnotationProposalView> {
      const input = request(annotationRequests.propose, raw);
      const { base, known } = database.read(({ sql }) => {
        const found = recordTargetIn(sql, instanceId, input.target, input.namespace);
        if (!found.exact)
          throw appError("input.expected_required", { details: { target: found.ref.identifier } });
        const known = new Map<string, ConceptRevisionView>(
          Object.entries(input.knownConcepts ?? {}).map(([key, target]) => [
            key,
            exactConceptIn(sql, found.namespace, target),
          ]),
        );
        return { base: revisionIn(sql, found.namespace, found.exact.id).summary, known };
      });
      const context: AnnotationContext = {
        revision: base.revision,
        bodyRef: base.bodyRef,
        ...(await currentBlocks(materials, base.bodyRef, call)),
        candidates: Object.fromEntries([...known].map(([key, concept]) => [key, concept.ref])),
      };
      const selection = { ref: context.bodyRef };
      if (input.proposal) preparePositions(input.proposal, context);
      const completion = input.proposal
        ? {
            value: parseJson(input.proposal),
            files: [],
            inputs: [{ source: selection, delivered: [selection], role: "context" as const }],
            producer: { kind: "application" as const, name: annotationTaskId },
          }
        : await tasks.run(
            {
              task: annotationTaskId,
              variables: {
                known: [...known].map(([key, { label, description }]) => ({
                  key,
                  label,
                  description,
                })),
              },
              materials: context.blocks.map(({ selection }) => ({
                source: selection,
                role: "primary",
              })),
              ...(input.model && { model: input.model }),
            },
            call,
          );
      const saved = await results.save(
        {
          ...completion,
          producer: {
            ...completion.producer,
            details: parseJson({
              nousAnnotation: context,
              model:
                "details" in completion.producer ? (completion.producer.details ?? null) : null,
            }),
          },
        },
        call,
      );
      return annotated(saved);
    },
    async readProposal(raw: AnnotationRequest<"readProposal">, call?: CallOptions) {
      const { result } = request(annotationRequests.readProposal, raw);
      return annotated(await results.read(result, call));
    },
  };
}

function annotated(result: SavedResult): AnnotationProposalView {
  try {
    return parseStoredProposal(result);
  } catch (cause) {
    if (cause instanceof AppError) {
      const details =
        cause.details && typeof cause.details === "object" && !Array.isArray(cause.details)
          ? cause.details
          : {};
      throw appError(cause.code, { cause, details: { ...details, result: result.ref } });
    }
    throw cause;
  }
}
