import { appError, parseValue, type CallOptions } from "@themelios/core";
import type { Manuscripts, NamespaceSelector } from "../manuscripts/index.js";
import type { createWave } from "../wave/index.js";
import { feedbackRequests, type FeedbackRequest, type FeedbackTarget } from "./contracts.js";
import type { FeedbackStore } from "./store.js";

type Wave = ReturnType<typeof createWave>;

export function createFeedback(
  store: FeedbackStore,
  manuscripts: Pick<Manuscripts, "read" | "resolveNamespace">,
  wave: Pick<Wave, "readEvidence" | "followEvidence">,
) {
  const selected = (namespace?: NamespaceSelector) =>
    namespace === undefined ? undefined : manuscripts.resolveNamespace({ namespace }).ref.id;

  return {
    async record(raw: FeedbackRequest<"record">, call?: CallOptions) {
      const { target, namespace, ...opinion } = parseValue(
        feedbackRequests.record,
        raw,
        "input.invalid",
      );
      let fixed: FeedbackTarget;
      let namespaceId: string;
      if (target.kind === "revision") {
        const source = await manuscripts.read(
          { target: target.revision, namespace, range: target.range },
          call,
        );
        if (typeof target.revision === "string" && source.revision.identifier !== target.revision) {
          throw appError("input.expected_required", { details: { target: target.revision } });
        }
        fixed = {
          kind: "revision",
          revision: source.revision,
          selection: source.selection.selections[0]!,
        };
        namespaceId = source.namespace.ref.id;
      } else {
        const evidence = await wave.readEvidence({ ref: target.ref }, call);
        if (target.rank !== undefined)
          await wave.followEvidence({ ref: target.ref, rank: target.rank }, call);
        namespaceId = evidence.view.namespace.ref.id;
        const expected = selected(namespace);
        if (expected !== undefined && expected !== namespaceId)
          throw appError("cognition.namespace_mismatch");
        fixed = target;
      }
      return store.record({ target: fixed, namespaceId, ...opinion });
    },
    read(raw: FeedbackRequest<"read">) {
      const { ref, namespace } = parseValue(feedbackRequests.read, raw, "input.invalid");
      return store.read(ref, selected(namespace));
    },
    list(raw: FeedbackRequest<"list">) {
      const { namespace, category, limit } = parseValue(
        feedbackRequests.list,
        raw,
        "input.invalid",
      );
      return store.list(manuscripts.resolveNamespace({ namespace }).ref.id, category, limit);
    },
    resolve(raw: FeedbackRequest<"resolve">) {
      const { ref, namespace, ...decision } = parseValue(
        feedbackRequests.resolve,
        raw,
        "input.invalid",
      );
      return store.resolve(ref, selected(namespace), decision);
    },
  };
}
