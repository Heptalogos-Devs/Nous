import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  AppError,
  appError,
  decodeUtf8,
  resultFile,
  throwIfAborted,
  type ArtifactRef,
  type CallOptions,
  type Completed,
} from "@themelios/core";
import type { ReadSql, WriteTransaction } from "@themelios/storage";
import {
  feedbackAttachmentSchema,
  manuscriptMetadataSchema,
  manuscriptRequests,
  type DraftRef,
  type DraftView,
  type ManuscriptMetadata,
  type ManuscriptRequest,
  type Namespace,
  type NamespaceSelector,
  type RecordOutcome,
} from "./contracts.js";
import {
  allocateIdentifier,
  fingerprintFor,
  namespaceIn,
  recordTargetIn,
  referenceRevision,
  request,
  requireHead,
} from "./identities.js";
import { validateCitations } from "./markdown.js";
import {
  metadataFor,
  outcomeIn,
  revisionIn,
  sameMetadata,
  writeRevisionIn,
} from "./record-store.js";
import { attachFeedback, withBody, type ManuscriptContext } from "./records.js";
import { citationSetsIn, expandSources, modifySources, saveDocumentIn } from "./sources.js";
import { loadMarkdown, unifiedDiff } from "./text.js";

interface DraftRow {
  id: string;
  namespace_id: string;
  identifier: string;
  document_id: string;
  metadata_json: string;
  feedback_json: string;
  intent: DraftView["intent"];
  change_kind: DraftView["changeKind"];
  reason: string | null;
  base_revision_id: string | null;
  parent_id: string | null;
  result_ref: ArtifactRef | null;
  composition_result_ref: ArtifactRef | null;
  adopted_revision_id: string | null;
  recorded_at: string;
  body_ref: ArtifactRef;
  fingerprint: string | null;
}

type DraftInput = Omit<
  DraftView,
  | "ref"
  | "body"
  | "bodyRef"
  | "sourceViews"
  | "recordedAt"
  | "adoptedRevision"
  | "diff"
  | "compositionResultRef"
>;
export interface DraftComposition {
  completed: Completed;
  output: string;
}
type DraftState = NonNullable<ReturnType<typeof draftStateIn>>;

function lookupDraft(sql: ReadSql, address: string): DraftRow | null {
  return sql
    .query<DraftRow, [string, string]>(
      `
    SELECT a.*, d.body_ref, c.recorded_at FROM nous_drafts a
    JOIN nous_documents d ON d.id = a.document_id JOIN commits c ON c.seq = a.recorded_seq
    WHERE a.id = ? OR a.identifier = ?
  `,
    )
    .get(address, address);
}

function draftRef(row: DraftRow, ns: Namespace): DraftRef {
  return {
    id: row.id,
    identifier: row.identifier,
    namespaceId: row.namespace_id,
    instanceId: ns.ref.instanceId,
  };
}

function draftStateIn(
  sql: ReadSql,
  instanceId: string,
  target: string | DraftRef,
  selector?: NamespaceSelector,
) {
  const namespace = namespaceIn(
    sql,
    instanceId,
    selector,
    typeof target === "string" ? undefined : target,
  );
  const row = lookupDraft(sql, typeof target === "string" ? target : target.id);
  if (!row)
    throw appError("cognition.draft_not_found", {
      details: { draft: typeof target === "string" ? target : target.identifier },
    });
  if (row.namespace_id !== namespace.ref.id)
    throw appError("cognition.namespace_mismatch", {
      details: { draft: row.identifier, namespace: namespace.name },
    });
  const ref = draftRef(row, namespace);
  if (typeof target !== "string" && ref.identifier !== target.identifier)
    throw appError("cognition.target_mismatch", { details: { draft: target.identifier } });
  const exact = (id: string | null) =>
    id === null ? undefined : referenceRevision(sql, id, namespace.ref.instanceId);
  return {
    row,
    ref,
    namespace,
    metadata: manuscriptMetadataSchema.parse(JSON.parse(row.metadata_json)),
    feedback: feedbackAttachmentSchema.parse(JSON.parse(row.feedback_json)),
    citations: citationSetsIn(sql, namespace, [row.document_id]).get(row.document_id) ?? [],
    base: exact(row.base_revision_id),
    adoptedRevision: exact(row.adopted_revision_id),
    parent: row.parent_id ? draftRef(lookupDraft(sql, row.parent_id)!, namespace) : undefined,
  };
}

function receiptIn(
  sql: ReadSql,
  ns: Namespace,
  key?: string,
  fingerprint?: string,
): DraftState | undefined {
  if (key === undefined) return;
  const row = sql
    .query<{ id: string; fingerprint: string }, [string, string]>(
      "SELECT id, fingerprint FROM nous_drafts WHERE namespace_id = ? AND request_key = ?",
    )
    .get(ns.ref.id, key);
  if (!row) return;
  if (row.fingerprint !== fingerprint)
    throw appError("input.write_key_reused", { details: { key } });
  return draftStateIn(sql, ns.ref.instanceId, row.id, ns.ref);
}

class ReplayedDraft extends Error {
  constructor(readonly state: DraftState) {
    super("Repeated draft write");
  }
}

/** Draft contents are frozen, and only their default adoption link is set later. */
export function draftOperations(context: ManuscriptContext) {
  const { database, materials, results, instanceId } = context;

  async function readView(
    state: DraftState,
    sources: boolean,
    call?: CallOptions,
  ): Promise<DraftView> {
    const { row, ref, metadata, citations, base, parent, adoptedRevision } = state;
    const baseBody =
      base && database.read(({ sql }) => revisionIn(sql, state.namespace, base.id).summary.bodyRef);
    const [body, prior, sourceViews] = await Promise.all([
      materials.text({ ref: row.body_ref }, call),
      baseBody ? materials.text({ ref: baseBody }, call) : undefined,
      sources ? expandSources(materials, citations, call) : {},
    ]);
    return {
      ...metadata,
      ...state.feedback,
      ref,
      body,
      bodyRef: row.body_ref,
      citations,
      sourceViews,
      intent: row.intent,
      changeKind: row.change_kind,
      recordedAt: row.recorded_at,
      ...(parent && { parent }),
      ...(base && { base, diff: unifiedDiff(base.identifier, ref.identifier, prior!, body) }),
      ...(adoptedRevision && { adoptedRevision }),
      ...(row.reason !== null && { reason: row.reason }),
      ...(row.result_ref !== null && { resultRef: row.result_ref }),
      ...(row.composition_result_ref !== null && {
        compositionResultRef: row.composition_result_ref,
      }),
    };
  }

  async function adoptDraftContent(
    body: Awaited<ReturnType<typeof loadMarkdown>>,
    attach: (
      tx: WriteTransaction,
      ref: ArtifactRef,
      compositionRef: ArtifactRef | null,
    ) => DraftState,
    call?: CallOptions,
    composition?: DraftComposition,
  ): Promise<DraftState> {
    if (!composition) return withBody(context, body, (tx, ref) => attach(tx, ref, null), call);
    if (!results) throw appError("cognition.composition_unavailable");
    const { material } = resultFile(composition.completed, composition.output);
    if (
      !("bytes" in material) ||
      material.mediaType !== "text/markdown" ||
      decodeUtf8(material.bytes) !== body.text
    )
      throw appError("cognition.composition_body_mismatch");
    return results.adopt(
      composition.completed,
      (tx, saved) => attach(tx, resultFile(saved, composition.output).material.ref, saved.ref),
      call,
    );
  }

  async function save(
    namespace: Namespace,
    body: Awaited<ReturnType<typeof loadMarkdown>>,
    values: (tx: WriteTransaction) => DraftInput,
    writeKey: string | undefined,
    fingerprint: string | undefined,
    call?: CallOptions,
    composition?: DraftComposition,
  ): Promise<DraftView> {
    let state: DraftState;
    const attach = (tx: WriteTransaction, ref: ArtifactRef, compositionRef: ArtifactRef | null) => {
      const ns = namespaceIn(tx.sql, instanceId, namespace.ref);
      const previous = receiptIn(tx.sql, ns, writeKey, fingerprint);
      if (previous) throw new ReplayedDraft(previous);
      const {
        intent,
        changeKind,
        reason,
        base,
        parent,
        resultRef,
        citations,
        feedbackRefs,
        feedbackMappings,
        ...metadata
      } = values(tx);
      const document = saveDocumentIn(tx, ns, ref, citations);
      const id = randomUUID();
      allocateIdentifier("drf", (identifier) =>
        Boolean(
          tx.sql.run(
            `
          INSERT INTO nous_drafts (id, namespace_id, identifier, document_id, metadata_json, feedback_json, intent, change_kind, reason, base_revision_id, parent_id, result_ref, composition_result_ref, recorded_seq, request_key, fingerprint)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (identifier) DO NOTHING
        `,
            id,
            ns.ref.id,
            identifier,
            document,
            JSON.stringify(metadata),
            JSON.stringify({ feedbackRefs, feedbackMappings }),
            intent,
            changeKind,
            reason ?? null,
            base?.id ?? null,
            parent?.id ?? null,
            resultRef ?? null,
            compositionRef,
            tx.seq,
            writeKey ?? null,
            fingerprint ?? null,
          ).changes,
        ),
      );
      return draftStateIn(tx.sql, instanceId, id, ns.ref);
    };
    try {
      state = await adoptDraftContent(body, attach, call, composition);
    } catch (error) {
      const replay = error instanceof AppError ? error.cause : error;
      if (!(replay instanceof ReplayedDraft)) throw error;
      state = replay.state;
    }
    return readView(state, false, call);
  }

  function adoptedIn(
    sql: ReadSql,
    state: DraftState,
    title: string | undefined,
  ): RecordOutcome | undefined {
    const exact = state.adoptedRevision;
    if (!exact) return;
    const found = recordTargetIn(sql, instanceId, exact, state.namespace.ref);
    const saved = outcomeIn(sql, state.namespace, found.row, exact, false);
    if (title !== undefined && saved.title !== title)
      throw appError("cognition.draft_already_adopted", {
        details: { draft: state.ref, adoptedRevision: exact },
      });
    return saved;
  }

  return {
    async createDraft(
      raw: ManuscriptRequest<"createDraft">,
      call?: CallOptions,
      composition?: DraftComposition,
    ) {
      const input = request(manuscriptRequests.createDraft, raw);
      const { intent = "new", writeKey, resultRef } = input;
      const fingerprint = fingerprintFor(writeKey, input);
      if ((intent === "edit" || intent === "rewrite") !== (input.base !== undefined))
        throw appError("input.invalid", {
          details: { intent, reason: "edit and rewrite require one exact base revision" },
        });
      if (input.feedbackRefs?.length && input.base === undefined)
        throw appError("input.feedback_requires_base");
      const prepared = database.read(({ sql }) => {
        const target =
          input.base === undefined
            ? undefined
            : recordTargetIn(sql, instanceId, input.base, input.namespace);
        if (target && (!target.exact || (intent === "rewrite" && target.ref.kind !== "journal")))
          throw appError("input.invalid", {
            details: {
              reason:
                intent === "rewrite"
                  ? "rewrite requires an exact Journal revision"
                  : "edit requires an exact manuscript revision",
            },
          });
        const namespace = target?.namespace ?? namespaceIn(sql, instanceId, input.namespace);
        const earlier = receiptIn(sql, namespace, writeKey, fingerprint);
        const base = target?.exact;
        const original =
          base === undefined ? undefined : revisionIn(sql, namespace, base.id).summary;
        return { namespace, earlier, base, original };
      });
      const { namespace, earlier, base, original } = prepared;
      if (earlier) return readView(earlier, false, call);
      if (resultRef && materials.inspect(resultRef).kind !== "result")
        throw appError("cognition.draft_result_required", { details: { result: resultRef } });
      const [body, citations] = await Promise.all([
        loadMarkdown(materials, input.body, call),
        modifySources(
          database,
          materials,
          namespace,
          original?.citations ?? [],
          { add: input.sources },
          call,
        ),
      ]);
      return save(
        namespace,
        body,
        (tx) => ({
          ...metadataFor(
            input,
            body.markdown.heading,
            tx.recordedAt,
            intent === "reflection" ? "reflection" : "record",
            original,
          ),
          intent,
          base,
          citations,
          resultRef,
          changeKind: input.changeKind ?? "edit",
          reason: input.reason,
          feedbackRefs: input.feedbackRefs,
          feedbackMappings: input.feedbackMappings,
        }),
        writeKey,
        fingerprint,
        call,
        composition,
      );
    },
    readDraft(raw: ManuscriptRequest<"readDraft">, call?: CallOptions) {
      const input = request(manuscriptRequests.readDraft, raw);
      return readView(
        database.read(({ sql }) => draftStateIn(sql, instanceId, input.draft, input.namespace)),
        input.sources ?? false,
        call,
      );
    },
    async reviseDraft(raw: ManuscriptRequest<"reviseDraft">, call?: CallOptions) {
      const input = request(manuscriptRequests.reviseDraft, raw);
      const fingerprint = fingerprintFor(input.writeKey, input);
      const { state, earlier } = database.read(({ sql }) => {
        const state = draftStateIn(sql, instanceId, input.draft, input.namespace);
        return { state, earlier: receiptIn(sql, state.namespace, input.writeKey, fingerprint) };
      });
      if (earlier) return readView(earlier, false, call);
      const [body, citations, before] = await Promise.all([
        loadMarkdown(materials, input.body, call),
        modifySources(
          database,
          materials,
          state.namespace,
          state.citations,
          input.sourceChanges,
          call,
        ),
        materials.text({ ref: state.row.body_ref }, call),
      ]);
      const prepared = body.text === before ? { ...body, existing: state.row.body_ref } : body;
      return save(
        state.namespace,
        prepared,
        (tx) => ({
          ...metadataFor({}, body.markdown.heading, tx.recordedAt, null, state.metadata),
          ...state.feedback,
          intent: state.row.intent,
          changeKind: state.row.change_kind,
          ...(state.row.reason && { reason: state.row.reason }),
          ...(state.row.result_ref && { resultRef: state.row.result_ref }),
          base: state.base,
          parent: state.ref,
          citations,
        }),
        input.writeKey,
        fingerprint,
        call,
      );
    },
    async adoptDraft(
      raw: ManuscriptRequest<"adoptDraft">,
      call?: CallOptions,
    ): Promise<RecordOutcome> {
      const { draft, namespace, fork, title } = request(manuscriptRequests.adoptDraft, raw);
      throwIfAborted(call?.signal);
      const { state, adopted, base } = database.read(({ sql }) => {
        const state = draftStateIn(sql, instanceId, draft, namespace);
        const adopted = fork ? undefined : adoptedIn(sql, state, title);
        const base =
          !adopted && !fork && state.base
            ? revisionIn(sql, state.namespace, state.base.id).summary
            : undefined;
        return { state, adopted, base };
      });
      if (adopted) return adopted;
      const [body, prior] = await Promise.all([
        loadMarkdown(materials, { ref: state.row.body_ref }, call),
        base ? materials.text({ ref: base.bodyRef }, call) : undefined,
      ]);
      validateCitations(body.markdown, state.citations);
      const metadata: ManuscriptMetadata =
        title === undefined ? state.metadata : { ...state.metadata, title, titleSource: "user" };
      const unchanged =
        base &&
        prior === body.text &&
        isDeepStrictEqual(base.citations, state.citations) &&
        sameMetadata(base, metadata);
      throwIfAborted(call?.signal);
      try {
        return database.write((tx) => {
          const current = draftStateIn(tx.sql, instanceId, state.ref, state.namespace.ref);
          const earlier = fork ? undefined : adoptedIn(tx.sql, current, title);
          if (earlier) return earlier;
          const write = {
            namespace: current.namespace,
            documentId: current.row.document_id,
            resultRef: current.row.result_ref ?? undefined,
            reason: current.row.reason ?? undefined,
            metadata,
          };
          const expected = fork ? undefined : current.base;
          if (!expected && current.feedback.feedbackRefs?.length)
            throw appError("input.feedback_requires_base");
          let saved: RecordOutcome;
          if (expected) {
            const { row } = recordTargetIn(tx.sql, instanceId, expected, current.namespace.ref);
            requireHead(tx.sql, row, expected);
            saved = unchanged
              ? outcomeIn(tx.sql, current.namespace, row, expected, false)
              : writeRevisionIn(tx, write, {
                  from: "head",
                  row,
                  expected,
                  changeKind: current.row.change_kind,
                });
          } else {
            saved = writeRevisionIn(tx, write, { from: "new", kind: "journal", remember: true });
          }
          attachFeedback(context, tx, expected, saved.revision, current.feedback);
          if (!fork)
            tx.sql.run(
              "UPDATE nous_drafts SET adopted_revision_id = ? WHERE id = ?",
              saved.revision.id,
              current.ref.id,
            );
          return saved;
        });
      } catch (cause) {
        if (cause instanceof AppError && cause.code === "cognition.revision_conflict") {
          const details =
            cause.details && typeof cause.details === "object" && !Array.isArray(cause.details)
              ? cause.details
              : {};
          throw appError(cause.code, { cause, details: { ...details, draft: state.ref } });
        }
        throw cause;
      }
    },
  };
}
