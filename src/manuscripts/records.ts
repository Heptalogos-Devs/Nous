import { isDeepStrictEqual } from "node:util";
import type { Materials, Results } from "@themelios/content";
import {
  appError,
  throwIfAborted,
  type ArtifactRef,
  type CallOptions,
  type Selection,
} from "@themelios/core";
import type { Database, TransactionResult, WriteTransaction } from "@themelios/storage";
import {
  manuscriptRequests,
  type FeedbackAttachment,
  type ManuscriptRequest,
  type NamespaceRef,
  type RecordOutcome,
  type RecordRef,
  type RecordView,
  type RevisionDiff,
  type RevisionRef,
  type RevisionSummary,
} from "./contracts.js";
import {
  advanceGeneration,
  expectedIn,
  fingerprintFor,
  namespaceIn,
  recordTargetIn,
  request,
  requireHead,
} from "./identities.js";
import { validateCitations } from "./markdown.js";
import {
  captureIn,
  describeRevisionsIn,
  historyIn,
  listIn,
  metadataFor,
  outcomeIn,
  receiptIn,
  revisionIn,
  sameMetadata,
  writeRevisionIn,
} from "./record-store.js";
import { expandSources, freezeSources, modifySources, saveDocumentIn } from "./sources.js";
import { applyTextChanges, loadMarkdown, prepareMarkdown, unifiedDiff } from "./text.js";

export interface ManuscriptContext {
  database: Database;
  materials: Materials;
  results?: Results;
  instanceId: string;
  applyFeedbackIn?(
    tx: WriteTransaction,
    input: {
      base: RevisionRef;
      applied: RevisionRef;
      references: readonly string[];
      mappings?: Readonly<Record<string, string>>;
    },
  ): void;
}
type RevisionRequest = ManuscriptRequest<"replace"> | ManuscriptRequest<"apply">;

export function attachFeedback(
  context: ManuscriptContext,
  tx: WriteTransaction,
  base: RevisionRef | undefined,
  applied: RevisionRef,
  input: FeedbackAttachment,
): void {
  if (!input.feedbackRefs?.length) return;
  if (!base) throw appError("input.feedback_requires_base");
  if (!context.applyFeedbackIn) throw appError("cognition.feedback_unavailable");
  context.applyFeedbackIn(tx, {
    base,
    applied,
    references: input.feedbackRefs,
    ...(input.feedbackMappings && { mappings: input.feedbackMappings }),
  });
}

/** New text and its owning business rows commit together through Content. */
export function withBody<Result>(
  { database, materials }: ManuscriptContext,
  body: ReturnType<typeof prepareMarkdown>,
  write: (tx: WriteTransaction, ref: ArtifactRef) => TransactionResult<Result>,
  call?: CallOptions,
): Promise<Result> {
  throwIfAborted(call?.signal);
  const { existing } = body;
  if (existing) return Promise.resolve(database.write<Result>((tx) => write(tx, existing)));
  return materials.adopt<Result>(body.input, (tx, { ref }) => write(tx, ref), call);
}

class ReplayedWrite extends Error {
  constructor(readonly outcome: RecordOutcome) {
    super("Repeated manuscript write");
  }
}

export function recordOperations(context: ManuscriptContext) {
  const { database, materials, instanceId } = context;

  async function create(
    raw: ManuscriptRequest<"addNote">,
    kind: RecordRef["kind"],
    call?: CallOptions,
  ): Promise<RecordOutcome> {
    const ns = database.read(({ sql }) => namespaceIn(sql, instanceId, raw.namespace));
    const [body, citations] = await Promise.all([
      loadMarkdown(materials, raw.body, call),
      freezeSources(database, materials, ns, raw.sources ?? [], [], call),
    ]);
    validateCitations(body.markdown, citations);
    return withBody(
      context,
      body,
      (tx, ref) => {
        const namespace = namespaceIn(tx.sql, instanceId, ns.ref);
        return writeRevisionIn(
          tx,
          {
            namespace,
            documentId: saveDocumentIn(tx, namespace, ref, citations),
            metadata: metadataFor(
              raw,
              body.markdown.heading,
              tx.recordedAt,
              kind === "journal" ? "record" : null,
            ),
          },
          { from: "new", kind, remember: raw.remember ?? kind === "journal" },
        );
      },
      call,
    );
  }

  async function edit(input: RevisionRequest, call?: CallOptions): Promise<RecordOutcome> {
    throwIfAborted(call?.signal);
    const { writeKey } = input;
    const { after: _after, ...mutation } = input;
    const fingerprint = fingerprintFor(writeKey, mutation);
    const start = database.read(({ sql }) => {
      const { target, namespace, expected } = input;
      const found = recordTargetIn(sql, instanceId, target, namespace);
      if (writeKey !== undefined) {
        const earlier = receiptIn(sql, found.namespace, found.row, writeKey, fingerprint!);
        if (earlier) return { earlier };
      }
      const base = expectedIn(sql, found, expected);
      requireHead(sql, found.row, base);
      return { base, ...revisionIn(sql, found.namespace, base.id) };
    });
    if (start.earlier) return start.earlier;
    const { base, summary: old } = start;
    const [text, citations] = await Promise.all([
      materials.text({ ref: old.bodyRef }, call),
      modifySources(database, materials, old.namespace, old.citations, input.sourceChanges, call),
    ]);
    const body =
      "changes" in input
        ? prepareMarkdown(applyTextChanges(old.bodyRef, text, input.changes))
        : await loadMarkdown(materials, input.body, call);
    validateCitations(body.markdown, citations);
    const bodyChanged = body.text !== text;
    const citationsChanged = !isDeepStrictEqual(citations, old.citations);
    const documentChanged = bodyChanged || citationsChanged;
    const prepared = bodyChanged ? body : { ...body, existing: old.bodyRef };

    try {
      return await withBody(
        context,
        prepared,
        (tx, bodyRef) => {
          const found = recordTargetIn(tx.sql, instanceId, base.record, old.namespace.ref);
          const { row, namespace } = found;
          if (writeKey !== undefined) {
            const earlier = receiptIn(tx.sql, namespace, row, writeKey, fingerprint!);
            if (earlier) throw new ReplayedWrite(earlier);
          }
          requireHead(tx.sql, row, base);
          const metadata = metadataFor(input, body.markdown.heading, tx.recordedAt, null, old);
          const saved =
            documentChanged || !sameMetadata(old, metadata)
              ? writeRevisionIn(
                  tx,
                  {
                    namespace,
                    documentId: documentChanged
                      ? saveDocumentIn(tx, namespace, bodyRef, citations)
                      : start.documentId,
                    metadata,
                    reason: input.reason,
                  },
                  { from: "head", row, expected: base, changeKind: input.changeKind ?? "edit" },
                )
              : outcomeIn(tx.sql, namespace, row, base, false);
          attachFeedback(context, tx, base, saved.revision, input);
          if (writeKey !== undefined)
            tx.sql.run(
              "INSERT INTO nous_write_receipts (record_id, request_key, fingerprint, revision_id) VALUES (?, ?, ?, ?)",
              row.id,
              writeKey,
              fingerprint!,
              saved.revision.id,
            );
          return saved;
        },
        call,
      );
    } catch (error) {
      if (error instanceof ReplayedWrite) return error.outcome;
      throw error;
    }
  }

  async function readView(
    summary: RevisionSummary,
    range: ManuscriptRequest<"read">["range"],
    sources: boolean,
    call?: CallOptions,
  ): Promise<RecordView> {
    const selection: Selection = {
      ref: summary.bodyRef,
      ...(range && { range: { kind: "text", ...range } }),
    };
    const [body, sourceViews] = await Promise.all([
      materials.text(selection, call),
      sources ? expandSources(materials, summary.citations, call) : {},
    ]);
    return {
      ...summary,
      body,
      selection: { revision: summary.revision, selections: [selection] },
      sourceViews,
    };
  }

  function membership(
    raw: ManuscriptRequest<"archive">,
    update: { archived?: boolean; remember?: boolean },
    call?: CallOptions,
  ): RecordOutcome {
    throwIfAborted(call?.signal);
    return database.write((tx) => {
      const found = recordTargetIn(tx.sql, instanceId, raw.target, raw.namespace);
      const { row, namespace } = found;
      const base = expectedIn(tx.sql, found, raw.expected);
      requireHead(tx.sql, row, base);
      const archived = BigInt(update.archived ?? Boolean(row.archived));
      const remember = BigInt(update.remember ?? Boolean(row.remember));
      if (row.archived === archived && row.remember === remember)
        return outcomeIn(tx.sql, namespace, row, base, false);
      tx.sql.run(
        "UPDATE nous_manuscripts SET archived = ?, remember = ? WHERE id = ?",
        archived,
        remember,
        row.id,
      );
      const affectsCapture =
        (!row.archived && Boolean(row.remember)) !== (!archived && Boolean(remember));
      const updated = affectsCapture ? advanceGeneration(tx, namespace) : namespace;
      return outcomeIn(tx.sql, updated, { ...row, archived, remember }, base, true);
    });
  }

  function captureIndex(raw: ManuscriptRequest<"capture"> = {}) {
    const { namespace: selector, includeReview } = request(manuscriptRequests.capture, raw);
    return database.read(({ sql }) => {
      const namespace = namespaceIn(sql, instanceId, selector);
      return { namespace, records: captureIn(sql, namespace, includeReview ?? false) };
    });
  }

  return {
    async prepareSources(raw: ManuscriptRequest<"prepareSources">, call?: CallOptions) {
      const {
        namespace: selector,
        sources,
        reserved,
        prefix,
      } = request(manuscriptRequests.prepareSources, raw);
      const namespace = database.read(({ sql }) => namespaceIn(sql, instanceId, selector));
      const citations = await freezeSources(
        database,
        materials,
        namespace,
        sources,
        reserved ?? [],
        call,
        prefix,
      );
      return { namespace, citations };
    },
    addNote(raw: ManuscriptRequest<"addNote">, call?: CallOptions) {
      return create(request(manuscriptRequests.addNote, raw), "note", call);
    },
    createJournal(raw: ManuscriptRequest<"createJournal">, call?: CallOptions) {
      return create(request(manuscriptRequests.createJournal, raw), "journal", call);
    },
    async read(raw: ManuscriptRequest<"read">, call?: CallOptions) {
      const { target, namespace, range, sources } = request(manuscriptRequests.read, raw);
      const fixed = database.read(({ sql }) => {
        const found = recordTargetIn(sql, instanceId, target, namespace);
        return revisionIn(sql, found.namespace, found.exact?.id ?? found.row.head_id).summary;
      });
      return readView(fixed, range, sources ?? false, call);
    },
    list(raw: ManuscriptRequest<"list"> = {}, call?: CallOptions) {
      const {
        namespace,
        kind,
        archived = false,
        limit = -1,
        offset = 0,
      } = request(manuscriptRequests.list, raw);
      throwIfAborted(call?.signal);
      return database.read(({ sql }) =>
        listIn(sql, namespaceIn(sql, instanceId, namespace), kind, archived, limit, offset),
      );
    },
    replace(raw: ManuscriptRequest<"replace">, call?: CallOptions) {
      return edit(request(manuscriptRequests.replace, raw), call);
    },
    apply(raw: ManuscriptRequest<"apply">, call?: CallOptions) {
      return edit(request(manuscriptRequests.apply, raw), call);
    },
    history(raw: ManuscriptRequest<"history">, call?: CallOptions) {
      const { namespace, target } = request(manuscriptRequests.history, raw);
      throwIfAborted(call?.signal);
      return database.read(({ sql }) => {
        const found = recordTargetIn(sql, instanceId, target, namespace);
        return historyIn(sql, found.namespace, found.ref.id);
      });
    },
    async diff(raw: ManuscriptRequest<"diff">, call?: CallOptions): Promise<RevisionDiff> {
      const { left, right, namespace } = request(manuscriptRequests.diff, raw);
      const [first, last] = database.read(({ sql }) => {
        const a = recordTargetIn(sql, instanceId, left, namespace);
        const b = recordTargetIn(sql, instanceId, right, a.namespace.ref);
        return [
          revisionIn(sql, a.namespace, a.exact?.id ?? a.row.head_id).summary,
          revisionIn(sql, b.namespace, b.exact?.id ?? b.row.head_id).summary,
        ];
      });
      const [before, after] = await Promise.all([
        materials.text({ ref: first.bodyRef }, call),
        materials.text({ ref: last.bodyRef }, call),
      ]);
      return {
        left: first.revision,
        right: last.revision,
        unified: unifiedDiff(first.revision.identifier, last.revision.identifier, before, after),
      };
    },
    archive(raw: ManuscriptRequest<"archive">, call?: CallOptions) {
      return membership(request(manuscriptRequests.archive, raw), { archived: true }, call);
    },
    restore(raw: ManuscriptRequest<"restore">, call?: CallOptions) {
      return membership(request(manuscriptRequests.restore, raw), { archived: false }, call);
    },
    setRecall(raw: ManuscriptRequest<"setRecall">, call?: CallOptions) {
      const input = request(manuscriptRequests.setRecall, raw);
      return membership(input, { remember: input.enabled }, call);
    },
    captureIndex,
    describeRevisions(namespace: NamespaceRef, revisions: readonly RevisionRef[]) {
      return database.read(({ sql }) =>
        describeRevisionsIn(sql, namespaceIn(sql, instanceId, namespace), revisions),
      );
    },
    async capture(raw: ManuscriptRequest<"capture"> = {}, call?: CallOptions) {
      throwIfAborted(call?.signal);
      const captured = captureIndex(raw);
      const records = await Promise.all(
        captured.records.map((summary) => readView(summary, undefined, false, call)),
      );
      return { ...captured, records };
    },
  };
}
